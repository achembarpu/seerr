#!/usr/bin/env python3
"""Build Seerr's private research sidecar from the MovieLens 32M archive."""

import argparse
import csv
import io
import sqlite3
import struct
import tempfile
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from scipy import sparse

MIN_RATINGS = 20
NEIGHBORS = 220
ENTRY = struct.Struct("<If")


def rows(archive, name):
    with archive.open(f"ml-32m/{name}.csv") as stream:
        yield from csv.DictReader(io.TextIOWrapper(stream, encoding="utf-8"))


def year(seconds):
    return seconds.astype("datetime64[s]").astype("datetime64[Y]").astype(int) + 1970


def load(archive):
    links = {
        int(row["movieId"]): int(row["tmdbId"])
        for row in rows(archive, "links")
        if row["tmdbId"]
    }
    titles = {int(row["movieId"]): row["title"] for row in rows(archive, "movies")}
    dtype = [("user", "i4"), ("movie", "i4"), ("rating", "f4"), ("timestamp", "i8")]
    with archive.open("ml-32m/ratings.csv") as stream:
        events = np.loadtxt(stream, delimiter=",", skiprows=1, dtype=dtype)
    ratings = sparse.csr_matrix((events["rating"], (events["user"], events["movie"])))
    first = np.full(ratings.shape[0], np.iinfo("i8").max, dtype="i8")
    last = np.zeros_like(first)
    np.minimum.at(first, events["user"], events["timestamp"])
    np.maximum.at(last, events["user"], events["timestamp"])
    # MovieLens IDs start at one. Give the absent row no effective viewers.
    first[last == 0] = 0
    cohorts = np.clip((year(first) - 1995) // 2, 0, 14) * 15 + np.clip(
        (year(last) - 1995) // 2, 0, 14
    )
    return ratings, links, titles, cohorts


def affinity_inputs(ratings, movie_ids, cohorts):
    history = np.diff(ratings.indptr)
    mean = (np.asarray(ratings.sum(axis=1)).ravel() + 16 * 3.5) / (history + 16)
    weight = (1 + history / 160).astype("f4") ** -0.5
    weight[history == 0] = 0
    ratings = ratings[:, movie_ids].tocsr()
    centered = ratings.copy()
    repeats = np.diff(ratings.indptr)
    centered.data -= np.repeat(mean.astype("f4"), repeats)
    observed = ratings.copy()
    observed.data.fill(1)
    liked = observed.copy()
    liked.data[(centered.data <= -0.1) | (ratings.data < 3.5)] = 0
    liked.eliminate_zeros()

    # Compare films against the same cohorts of viewers. A 2019 film could
    # only be rated by people who still had an active account in 2019.
    cohort_size = np.maximum(0.01, np.bincount(cohorts, weights=weight)).astype("f4")
    group = sparse.csr_matrix((weight, (cohorts, np.arange(weight.size))))
    by_cohort = (group @ observed).toarray()
    liked_by_cohort = (group @ liked).toarray()
    viewers = np.sqrt(weight)[:, None]
    weighted_observed = observed.multiply(viewers).tocsr()
    weighted_liked = liked.multiply(viewers).tocsr()
    weighted_centered = centered.multiply(viewers).tocsr()
    squared = weighted_centered.power(2).tocsr()
    return (
        observed,
        weighted_observed,
        weighted_liked,
        weighted_centered,
        squared,
        by_cohort,
        liked_by_cohort,
        cohort_size,
    )


def build(archive, output, requested):
    ratings, links, titles, cohorts = load(archive)
    counts = np.bincount(ratings.indices, minlength=ratings.shape[1])
    # A duplicate external ID contributes only its best-supported MovieLens row.
    by_tmdb = {}
    for movie, tmdb in links.items():
        if movie < len(counts) and counts[movie] >= MIN_RATINGS and movie in titles:
            previous = by_tmdb.get(tmdb)
            if previous is None or counts[movie] > counts[previous]:
                by_tmdb[tmdb] = movie
    tmdb_ids = np.array(sorted(by_tmdb))
    movie_ids = np.array([by_tmdb[int(tmdb)] for tmdb in tmdb_ids])
    seeds = (
        np.flatnonzero(np.isin(tmdb_ids, list(requested)))
        if requested
        else np.arange(len(movie_ids))
    )
    if not len(seeds):
        raise ValueError("No requested films have enough ratings in this archive")

    (
        observed,
        views,
        likes,
        residual,
        squared,
        cohorts_seen,
        cohorts_liked,
        cohort_size,
    ) = affinity_inputs(ratings, movie_ids, cohorts)
    del ratings
    sources = [
        matrix.T.tocsr() for matrix in (observed, views, likes, residual, squared)
    ]

    output.executescript("""
        PRAGMA user_version = 1;
        CREATE TABLE film_titles (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE film_affinities (id INTEGER PRIMARY KEY, neighbors BLOB NOT NULL);
    """)
    output.executemany(
        "INSERT INTO film_titles VALUES (?, ?)",
        ((int(key), titles[movie]) for key, movie in zip(tmdb_ids, movie_ids)),
    )

    # Keep each temporary score matrix bounded instead of materializing all
    # film pairs. The sidecar only contains title identities and aggregate scores.
    for start in range(0, len(seeds), 32):
        block = seeds[start : start + 32]
        seen = (sources[1][block] @ views).toarray()
        favorite = (sources[2][block] @ likes).toarray()
        covariance = (sources[3][block] @ residual).toarray()
        variance = (sources[0][block] @ squared).toarray()
        variance *= (sources[4][block] @ observed).toarray()
        correlation = covariance / np.sqrt(variance + 1e-8)
        expected = (cohorts_seen[:, block].T / cohort_size) @ cohorts_seen
        expected_favorites = (cohorts_liked[:, block].T / cohort_size) @ cohorts_liked
        exposure = np.log1p(seen / (expected + 3)) / 3
        preference = np.log1p(favorite / (expected_favorites + 3)) / 3
        scores = (
            (0.50 * exposure + 0.25 * preference + 0.25 * correlation)
            * seen
            / (seen + 25)
        )

        records = []
        for index, values in zip(block, scores):
            values[index] = 0
            width = min(len(values), NEIGHBORS)
            neighbors = np.argpartition(values, -width)[-width:]
            neighbors = sorted(
                neighbors, key=lambda neighbor: (-values[neighbor], tmdb_ids[neighbor])
            )
            packed = b"".join(
                ENTRY.pack(int(tmdb_ids[neighbor]), values[neighbor])
                for neighbor in neighbors
                if values[neighbor] > 0
            )
            if packed:
                records.append((int(tmdb_ids[index]), packed))
        output.executemany("INSERT INTO film_affinities VALUES (?, ?)", records)
        if start % 1024 == 0:
            print(
                f"Processed {min(start + len(block), len(seeds)):,}/{len(seeds):,} source films",
                flush=True,
            )
    output.commit()
    return len(seeds)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Official ml-32m.zip file")
    parser.add_argument("output", type=Path, help="Destination SQLite sidecar")
    parser.add_argument(
        "--seeds", type=int, nargs="+", help="Limit source films to these TMDB IDs"
    )
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(
        dir=args.output.parent, prefix=".film-affinity-"
    ) as scratch:
        staged = Path(scratch) / "affinity.sqlite3"
        with (
            ZipFile(args.archive) as archive,
            closing(sqlite3.connect(staged)) as output,
        ):
            count = build(archive, output, set(args.seeds or []))
        staged.replace(args.output)
    print(f"Wrote {count:,} source films to {args.output}")


if __name__ == "__main__":
    main()
