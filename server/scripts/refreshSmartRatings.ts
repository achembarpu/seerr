import {
  decompressLineBatches,
  parseImdbRatings,
} from '@server/lib/searchIndex/importer';
import {
  publishRatingSnapshot,
  ratingSnapshotName,
  type PublishedRating,
} from '@server/lib/smartSearch/ratingSnapshot';
import type { SmartMediaType } from '@server/lib/smartSearch/types';
import { appDataPath } from '@server/utils/appDataVolume';
import axios from 'axios';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

const crosswalk = (type: SmartMediaType) =>
  `SELECT ?item ?${type} ?imdb WHERE {
    ?item wdt:${type === 'movie' ? 'P4947' : 'P4983'} ?${type}; wdt:P345 ?imdb.
  }`;

const criticsQuery = `SELECT ?item ?score ?reviews ?date ?rank WHERE {
  ?statement pq:P459 wd:Q108403393; pq:P447 wd:Q105584;
             ps:P444 ?score; wikibase:rank ?rank.
  ?item p:P444 ?statement.
  OPTIONAL { ?statement pq:P7887 ?reviews. }
  OPTIONAL { ?statement pq:P585 ?date. }
  FILTER(?rank != wikibase:DeprecatedRank)
  FILTER NOT EXISTS { ?statement pq:P518 ?part. }
}`;

const tsv = (feed: string, header: string) => {
  const [first, ...lines] = feed.trim().split(/\r?\n/u);
  if (first !== header || !lines.length)
    throw new Error('Invalid Wikidata TSV');
  return lines;
};
const itemId = (value: string) =>
  /^<https?:\/\/www\.wikidata\.org\/entity\/(Q\d+)>$/u.exec(value)?.[1];
const literal = (value = '') => value.replace(/^"(.*)"$/u, '$1');

export function parseRatingLinks(
  movies: string,
  television: string
): Map<string, { item: string; imdb: string }> {
  const links = new Map<string, { item: string; imdb: string }>();
  const reverse = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const [type, feed] of [
    ['movie', movies],
    ['tv', television],
  ] as const) {
    for (const line of tsv(feed, `?item\t?${type}\t?imdb`)) {
      const [entity, tmdb, id] = line.split('\t');
      const item = itemId(entity);
      const sourceId = literal(tmdb);
      const imdb = literal(id);
      if (!item || !/^[1-9]\d*$/u.test(sourceId) || !/^tt\d+$/u.test(imdb))
        continue;
      const key = `${type}:${sourceId}`;
      const previous = links.get(key);
      const previousKey = reverse.get(`${type}:${imdb}`);
      if (previous && (previous.item !== item || previous.imdb !== imdb))
        conflicts.add(key);
      if (previousKey && previousKey !== key) {
        conflicts.add(previousKey);
        conflicts.add(key);
      }
      links.set(key, { item, imdb });
      reverse.set(`${type}:${imdb}`, key);
    }
  }
  for (const key of conflicts) links.delete(key);
  return links;
}

export function parseCriticRatings(feed: string) {
  const ratings = new Map<
    string,
    {
      score: number;
      reviews: number | null;
      date: string | null;
      preferred: boolean;
    }
  >();
  for (const line of tsv(feed, '?item\t?score\t?reviews\t?date\t?rank')) {
    const [entity, rawScore, rawCount, rawDate, rank] = line.split('\t');
    const item = itemId(entity);
    const match = /^(\d{1,3})%$/u.exec(literal(rawScore));
    if (!item || !match || Number(match[1]) > 100) continue;
    const value = Number(rawCount);
    const reviews = Number.isSafeInteger(value) && value > 0 ? value : null;
    const date = /^"(\d{4}-\d{2}-\d{2})T/u.exec(rawDate)?.[1] ?? null;
    const preferred = rank.endsWith('#PreferredRank>');
    const previous = ratings.get(item);
    const first = date ?? '';
    const second = previous?.date ?? '';
    if (
      previous &&
      (first < second ||
        (first === second &&
          (Number(preferred) < Number(previous.preferred) ||
            (preferred === previous.preferred &&
              (reviews ?? 0) <= (previous.reviews ?? 0)))))
    )
      continue;
    ratings.set(item, { score: Number(match[1]), reviews, date, preferred });
  }
  return ratings;
}

export async function collectCatalogRatings(
  movies: string,
  television: string,
  critics: string,
  imdbStream: Readable
): Promise<PublishedRating[]> {
  const links = parseRatingLinks(movies, television);
  const tomatometer = parseCriticRatings(critics);
  const wanted = new Set([...links.values()].map(({ imdb }) => imdb));
  const scores = new Map<string, { average: number; votes: number }>();
  for await (const rate of parseImdbRatings(
    decompressLineBatches(imdbStream),
    true
  )) {
    if (rate.average !== undefined && wanted.has(rate.sourceId))
      scores.set(rate.sourceId, { average: rate.average, votes: rate.votes });
  }
  const rows: PublishedRating[] = [];
  for (const [key, { item, imdb }] of links) {
    const audience = scores.get(imdb);
    const rating = tomatometer.get(item);
    if (!audience && !rating) continue;
    rows.push({
      key,
      imdbId: imdb,
      imdbRating: audience?.average ?? null,
      imdbVotes: audience?.votes ?? null,
      tomatoScore: rating?.score ?? null,
      tomatoReviews: rating?.reviews ?? null,
      tomatoDate: rating?.date ?? null,
    });
  }
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--from-directory'))
    throw new Error('Usage: refreshSmartRatings [--from-directory path]');
  const directory = args[1];
  const query = async (sparql: string) =>
    (
      await axios.get<string>('https://query.wikidata.org/sparql', {
        params: { query: sparql },
        headers: {
          Accept: 'text/tab-separated-values',
          'User-Agent':
            'Seerr offline catalog ratings (https://github.com/seerr-team/seerr)',
        },
        timeout: 90000,
        responseType: 'text',
      })
    ).data;
  const [movies, television, critics] = await Promise.all(
    directory
      ? ['wd-movie-ids.tsv', 'wd-tv-ids.tsv', 'wd-rt-scores.tsv'].map((name) =>
          readFile(path.join(directory, name), 'utf8')
        )
      : [query(crosswalk('movie')), query(crosswalk('tv')), query(criticsQuery)]
  );
  const imdb = directory
    ? createReadStream(path.join(directory, 'title.ratings.tsv.gz'))
    : (
        await axios.get<Readable>(
          'https://datasets.imdbws.com/title.ratings.tsv.gz',
          {
            timeout: 120000,
            responseType: 'stream',
          }
        )
      ).data;
  const rows = await collectCatalogRatings(movies, television, critics, imdb);
  // A truncated feed must not replace a usable snapshot.
  if (
    rows.length < 10000 ||
    rows.filter((row) => row.tomatoScore !== null).length < 1000
  )
    throw new Error(
      'Ratings feeds were incomplete. Retaining the previous snapshot.'
    );
  const filename = path.join(appDataPath(), ratingSnapshotName);
  const count = await publishRatingSnapshot(filename, rows);
  const criticCount = rows.filter((row) => row.tomatoScore !== null).length;
  process.stdout.write(
    `Published ${count} title ratings, including ${criticCount} Tomatometer scores.\n`
  );
}

if (require.main === module)
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
