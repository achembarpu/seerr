import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import sqlite3 from 'sqlite3';
import { readFilmAffinity } from './filmAffinity';
import type { SmartDocument } from './types';

const movie = (
  sourceId: string,
  title: string,
  year: number
): SmartDocument => ({
  source: 'tmdb',
  sourceId,
  title,
  year,
  mediaType: 'movie',
  overview: '',
  originalLanguage: 'en',
  genreIds: [],
  voteAverage: 0,
  voteCount: 0,
  popularity: 0,
  card: {},
});

it('checks the movie identities in a read-only audience affinity snapshot', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'seerr-film-affinity-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const filename = path.join(root, 'affinity.sqlite3');
  const db = new sqlite3.Database(filename);
  const packed = Buffer.alloc(24);
  [2, 3, 4].forEach((id, rank) => {
    packed.writeUInt32LE(id, rank * 8);
    packed.writeFloatLE(0.5 - rank * 0.1, rank * 8 + 4);
  });
  await new Promise<void>((resolve, reject) =>
    db.exec(
      `PRAGMA user_version=1;
       CREATE TABLE film_titles (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
       CREATE TABLE film_affinities (id INTEGER PRIMARY KEY, neighbors BLOB NOT NULL);
       INSERT INTO film_titles VALUES (1, 'Mirror, The (1975)'),
         (2, 'Hate (Haine, La) (1995)'), (3, 'A Completely Different Film (1995)'),
         (4, 'La Piscine (1969)');
       INSERT INTO film_affinities VALUES (1, X'${packed.toString('hex')}');`,
      (error) => (error ? reject(error) : resolve())
    )
  );
  await new Promise<void>((resolve, reject) =>
    db.close((error) => (error ? reject(error) : resolve()))
  );
  const found = movie('2', 'La Haine', 1995);
  const store = {
    async findDocuments() {
      return [
        found,
        movie('3', 'The Wrong Film', 1995),
        movie('4', 'La Piscine', 2003),
      ];
    },
  };
  assert.deepEqual(
    await readFilmAffinity(filename, store, movie('1', 'The Mirror', 1975)),
    [{ document: found, score: 1 }]
  );
  assert.deepEqual(
    await readFilmAffinity(filename, store, movie('1', 'Another Mirror', 1975)),
    []
  );
});
