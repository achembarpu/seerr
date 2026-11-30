import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import sqlite3 from 'sqlite3';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const document = (id: string): SmartDocument => ({
  source: 'tmdb',
  sourceId: id,
  mediaType: 'movie',
  title: `Title ${id}`,
  overview: 'A story',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [12],
  voteAverage: 7,
  voteCount: 100,
  popularity: 1,
  card: { id },
});
const execute = (db: sqlite3.Database, sql: string) =>
  new Promise<void>((resolve, reject) =>
    db.exec(sql, (error) => (error ? reject(error) : resolve()))
  );
const insert = (db: sqlite3.Database, d: SmartDocument, v: Buffer) =>
  new Promise<void>((resolve, reject) =>
    db.run(
      `INSERT INTO smart_documents(source,sourceId,mediaType,language,year,voteAverage,voteCount,genres,hash,vector,document) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        d.source,
        d.sourceId,
        d.mediaType,
        d.originalLanguage,
        d.year,
        d.voteAverage,
        d.voteCount,
        JSON.stringify(d.genreIds),
        'old-hash',
        v,
        JSON.stringify(d),
      ],
      (error) => (error ? reject(error) : resolve())
    )
  );

it('moves existing embeddings into the only vector table and keeps updates atomic', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'single-index-'));
  const filename = path.join(directory, 'index.sqlite3');
  const original = new sqlite3.Database(filename);
  const initial = document('1');
  const vector = quantize([1, 0]);
  await execute(
    original,
    `CREATE TABLE smart_documents (
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, sourceId TEXT NOT NULL, mediaType TEXT NOT NULL,
    language TEXT NOT NULL, year INTEGER, voteAverage REAL NOT NULL, voteCount INTEGER NOT NULL,
    genres TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL, document TEXT NOT NULL,
    UNIQUE(source, sourceId, mediaType));
    CREATE INDEX smart_dense_cover ON smart_documents(mediaType, language, id, vector, voteCount, year, voteAverage, genres);
    CREATE TRIGGER smart_neighbors_update AFTER UPDATE ON smart_documents WHEN old.vector IS NOT new.vector BEGIN SELECT 1; END;`
  );
  await insert(original, initial, vector);
  await new Promise<void>((resolve, reject) =>
    original.close((error) => (error ? reject(error) : resolve()))
  );
  const store = new SmartStore(filename);
  try {
    assert.equal(await store.initialize(), 1);
    assert.deepEqual((await store.find('tmdb', 'movie', '1'))?.vector, vector);
    const internal = store as unknown as {
      all: <T>(sql: string) => Promise<T[]>;
      run: (sql: string) => Promise<unknown>;
    };
    const columns = await internal.all<{ name: string }>(
      'PRAGMA table_info(smart_documents)'
    );
    assert.ok(!columns.some(({ name }) => name === 'vector'));
    const [{ n }] = await internal.all<{ n: number }>(
      'SELECT count(*) AS n FROM smart_vectors'
    );
    assert.equal(n, 1);
    await internal.run(`CREATE TRIGGER injected_vector_failure BEFORE UPDATE ON smart_documents
      WHEN new.sourceId='1' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    await assert.rejects(
      store.upsert({ ...initial, title: 'Changed' }, quantize([-1, 0])),
      /injected failure/
    );
    const found = await store.find('tmdb', 'movie', '1');
    assert.equal(found?.document.title, initial.title);
    assert.deepEqual(found?.vector, vector);
    await internal.run('DROP TRIGGER injected_vector_failure');
    await store.upsert({ ...initial, title: 'Changed' }, quantize([-1, 0]));
    assert.equal(
      (await store.find('tmdb', 'movie', '1'))?.document.title,
      'Changed'
    );
    assert.deepEqual(
      (await store.find('tmdb', 'movie', '1'))?.vector,
      quantize([-1, 0])
    );
    await store.remove('tmdb', 'movie', '1');
    const [{ n: remaining }] = await internal.all<{ n: number }>(
      'SELECT count(*) AS n FROM smart_vectors'
    );
    assert.equal(remaining, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it(
  'ranks the same vector table in parallel with identical scores and ordering',
  { skip: !process.env.SEERR_TEST_VECTOR_EXTENSION },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'single-parallel-'));
    const store = new SmartStore(
      path.join(directory, 'index.sqlite3'),
      process.env.SEERR_TEST_VECTOR_EXTENSION
    );
    try {
      await store.initialize();
      await store.upsertBatch(
        Array.from({ length: 120 }, (_, i) => ({
          document: { ...document(String(i + 1)), voteCount: i * 10 },
          vector: quantize([Math.sin(i), Math.cos(i)]),
        }))
      );
      const internal = store as unknown as {
        lexicalTotal: number;
        scanParallel: (...args: unknown[]) => Promise<unknown>;
      };
      internal.lexicalTotal = 100_000;
      const parallel = internal.scanParallel.bind(store);
      const vectors = [quantize([1, 0]), quantize([0, 1])];
      for (const filters of [
        { mediaType: 'movie' as const },
        {
          language: 'en',
          yearFrom: 2019,
          yearTo: 2021,
          minRating: 6,
          minVotes: 200,
          genre: 12,
        },
        { language: 'fr' },
      ]) {
        internal.lexicalTotal = 100_000;
        let used = false;
        internal.scanParallel = async (...args) => {
          const result = await parallel(...args);
          used = !!result;
          return result;
        };
        const actual = await store.searchMany(vectors, filters, 20);
        assert.ok(used);
        internal.scanParallel = async () => undefined;
        assert.deepEqual(actual, await store.searchMany(vectors, filters, 20));
      }
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('keeps vote-filtered plot search on the compact metadata index', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const vector = quantize([1, 0]);
    await store.upsert({ ...document('1'), voteCount: 150 }, vector);
    await store.upsert({ ...document('2'), voteCount: 3 }, vector);
    const found = await store.searchLexical('story', { minVotes: 100 });
    assert.deepEqual(
      found.map(({ document }) => document.sourceId),
      ['1']
    );
  } finally {
    await store.close();
  }
});

it('applies repeated identities in a batch in order', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const original = document('1');
    const vector = quantize([1, 0]);
    await store.upsert(original, vector);
    await store.upsertBatch([
      {
        document: { ...original, title: 'Temporary' },
        vector: quantize([0, 1]),
      },
      { document: original, vector },
    ]);
    const found = await store.find('tmdb', 'movie', '1');
    assert.equal(found?.document.title, original.title);
    assert.deepEqual(found?.vector, vector);
  } finally {
    await store.close();
  }
});

it('does not rewrite embeddings for metadata-only updates', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const original = document('1');
    const vector = quantize([1, 0]);
    await store.upsert(original, vector);
    const internal = store as unknown as {
      all: <T>(sql: string) => Promise<T[]>;
      run: (sql: string) => Promise<unknown>;
    };
    await internal.run('CREATE TABLE vector_updates(n INTEGER)');
    await internal.run(`CREATE TRIGGER track_vector_updates AFTER UPDATE ON smart_vectors
      BEGIN INSERT INTO vector_updates(n) VALUES(1); END`);
    await store.upsert({ ...original, title: 'Updated title' }, vector);
    const [{ n: afterMetadata }] = await internal.all<{ n: number }>(
      'SELECT count(*) AS n FROM vector_updates'
    );
    assert.equal(afterMetadata, 0);
    await store.upsert(
      { ...original, title: 'New embedding' },
      quantize([0, 1])
    );
    const [{ n: afterVector }] = await internal.all<{ n: number }>(
      'SELECT count(*) AS n FROM vector_updates'
    );
    assert.equal(afterVector, 1);
  } finally {
    await store.close();
  }
});
