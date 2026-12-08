import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import type { SmartDocument } from './types';

export const ratingSnapshotName = 'smart-ratings.sqlite3';

export interface CatalogRating {
  imdbId: string;
  imdbRating: number | null;
  imdbVotes: number | null;
  tomatoScore: number | null;
  tomatoReviews: number | null;
  tomatoDate: string | null;
}

export type PublishedRating = CatalogRating & { key: string };

/** IMDb measures average audience ratings. Tomatometer measures critic approval. */
export function externalRatingEvidence(rating?: CatalogRating): number {
  if (!rating) return 0;
  const { imdbRating, imdbVotes, tomatoScore, tomatoReviews } = rating;
  const imdb =
    imdbRating !== null && imdbVotes !== null && imdbVotes > 0
      ? ((imdbRating - 6.7) / 3.3) * (imdbVotes / (imdbVotes + 1000))
      : 0;
  const critics =
    tomatoScore !== null && tomatoReviews !== null && tomatoReviews > 0
      ? ((tomatoScore - 70) / (tomatoScore >= 70 ? 30 : 70)) *
        (tomatoReviews / (tomatoReviews + 30))
      : 0;
  return 0.45 * Math.max(-1, Math.min(1, imdb)) + 0.2 * critics;
}

/** Evidence against recommending a title, scaled by the number of people who rated it. */
export function audienceDownside(
  document: Pick<
    SmartDocument,
    'mediaType' | 'voteAverage' | 'voteCount' | 'catalogRating'
  >
): number {
  const { voteAverage, voteCount, catalogRating } = document;
  // Film and series ratings have different lower ranges in the catalog.
  const baseline = document.mediaType === 'tv' ? 6.9 : 6.1;
  const evidence = (
    average: number | null | undefined,
    count: number | null | undefined,
    prior: number,
    center: number
  ) => {
    if (
      average == null ||
      !Number.isFinite(average) ||
      count == null ||
      !Number.isFinite(count) ||
      count <= 0
    )
      return 0;
    return (
      Math.max(-1, Math.min(1, (average - center) / 1.8)) *
      (count / (count + prior))
    );
  };
  const tmdb = evidence(
    voteAverage > 0 ? voteAverage : null,
    voteCount,
    60,
    baseline
  );
  const imdb = evidence(
    catalogRating?.imdbRating,
    catalogRating?.imdbVotes,
    250,
    baseline
  );
  const critics = evidence(
    catalogRating?.tomatoScore == null ? null : catalogRating.tomatoScore / 10,
    catalogRating?.tomatoReviews,
    30,
    6.6
  );
  // Audience disagreement can reflect taste. Critics have a smaller effect
  // because the Tomatometer measures the share of positive reviews.
  return Math.max(
    0,
    -Math.min(tmdb, imdb) - 0.65 * Math.max(0, tmdb, imdb) - 0.25 * critics
  );
}

export async function ratingSnapshotVersion(filename: string) {
  try {
    const file = await stat(filename, { bigint: true });
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function open(filename: string, mode: number): Promise<sqlite3.Database> {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filename, mode, (error) => {
      if (error) reject(error);
      else resolve(db);
    });
  });
}

function close(db: sqlite3.Database): Promise<void> {
  return new Promise((resolve, reject) => {
    db.close((error) => (error ? reject(error) : resolve()));
  });
}

/** Join the current candidate list against one local, immutable snapshot. */
export async function hydrateCatalogRatings(
  filename: string,
  documents: SmartDocument[],
  signal?: AbortSignal
): Promise<void> {
  const keys = new Map<string, SmartDocument[]>();
  for (const document of documents) {
    delete document.catalogRating;
    if (document.source !== 'tmdb') continue;
    const key = `${document.mediaType}:${document.sourceId}`;
    const group = keys.get(key) ?? [];
    group.push(document);
    keys.set(key, group);
  }
  signal?.throwIfAborted();
  if (!keys.size || !(await ratingSnapshotVersion(filename))) return;
  const db = await open(filename, sqlite3.OPEN_READONLY);
  try {
    signal?.throwIfAborted();
    const rows = await new Promise<PublishedRating[]>((resolve, reject) => {
      db.all<PublishedRating>(
        `SELECT r.* FROM json_each(?) k
          CROSS JOIN ratings r ON r.key = k.value`,
        [JSON.stringify([...keys.keys()])],
        (error, rows) => (error ? reject(error) : resolve(rows))
      );
    });
    signal?.throwIfAborted();
    for (const { key, ...rating } of rows)
      for (const document of keys.get(key) ?? [])
        document.catalogRating = rating;
  } finally {
    await close(db);
  }
}

/** Publish a complete snapshot while open readers keep the previous one. */
export async function publishRatingSnapshot(
  filename: string,
  ratings: Iterable<PublishedRating>
): Promise<number> {
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true });
  const scratch = await mkdtemp(path.join(directory, '.smart-ratings-'));
  const temporary = path.join(scratch, ratingSnapshotName);
  try {
    const db = await open(
      temporary,
      sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE
    );
    let count = 0;
    try {
      const exec = (sql: string) =>
        new Promise<void>((resolve, reject) => {
          db.exec(sql, (error) => (error ? reject(error) : resolve()));
        });
      await exec(`CREATE TABLE ratings (
        key TEXT PRIMARY KEY, imdbId TEXT NOT NULL, imdbRating REAL,
        imdbVotes INTEGER, tomatoScore INTEGER, tomatoReviews INTEGER,
        tomatoDate TEXT
      ) WITHOUT ROWID; BEGIN;`);
      let batch: PublishedRating[] = [];
      const write = async () => {
        if (!batch.length) return;
        const rows = batch;
        batch = [];
        await new Promise<void>((resolve, reject) => {
          db.run(
            `INSERT INTO ratings VALUES ${rows.map(() => '(?,?,?,?,?,?,?)').join(',')}`,
            rows.flatMap((r) => [
              r.key,
              r.imdbId,
              r.imdbRating,
              r.imdbVotes,
              r.tomatoScore,
              r.tomatoReviews,
              r.tomatoDate,
            ]),
            (error) => (error ? reject(error) : resolve())
          );
        });
        count += rows.length;
      };
      for (const rating of ratings) {
        batch.push(rating);
        if (batch.length >= 100) await write();
      }
      await write();
      if (!count)
        throw new Error('Refusing to publish an empty ratings snapshot');
      await exec('COMMIT');
    } finally {
      await close(db);
    }
    await rename(temporary, filename);
    return count;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
