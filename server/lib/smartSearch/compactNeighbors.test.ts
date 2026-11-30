import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os, { endianness } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import sqlite3 from 'sqlite3';
import { CompactNeighbors } from './compactNeighbors';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const extension = process.env.SEERR_TEST_VECTOR_EXTENSION;
const bonuses = Buffer.from(
  Float64Array.from(
    { length: 1001 },
    (_, i) => (0.015 * Math.log1p(i)) / Math.log(1001)
  ).buffer
);
const doc = (
  id: number,
  mediaType: 'movie' | 'tv' = 'movie'
): SmartDocument => ({
  source: 'tmdb',
  sourceId: String(id),
  mediaType,
  title: `Title ${id}`,
  overview: 'A story',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [12],
  voteAverage: 7,
  voteCount: id,
  popularity: 1,
  card: { id },
});
const head = async (store: SmartStore) => {
  const db = store as unknown as { all: <T>(sql: string) => Promise<T[]> };
  const [row] = await db.all<{
    epoch: string;
    sequence: number;
    token: string | null;
  }>(`SELECT
    (SELECT value FROM smart_state WHERE key='compactEpoch') AS epoch,
    COALESCE((SELECT MAX(seq) FROM smart_neighbor_changes),0) AS sequence,
    (SELECT token FROM smart_neighbor_lineage WHERE seq=(SELECT MAX(seq) FROM smart_neighbor_changes)) AS token`);
  return { ...row, token: row.token ?? '' };
};

it(
  'keeps compact results exact across incremental changes, deletion and stale snapshots',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'compact-neighbors-')
    );
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    const compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsertBatch(
        Array.from({ length: 80 }, (_, i) => ({
          document: doc(i + 1, i % 3 ? 'movie' : 'tv'),
          vector: quantize([1, (i + 1) / 80]),
        }))
      );
      const vectors = [quantize([1, 0]), quantize([0.8, 0.2])];
      await compact.sync();
      const inspection = new sqlite3.Database(
        `${filename}.neighbors-v1.sqlite3`,
        sqlite3.OPEN_READONLY
      );
      const [page] = await new Promise<{ page_size: number }[]>(
        (resolve, reject) =>
          inspection.all<{ page_size: number }>(
            'PRAGMA page_size',
            (error, rows) => (error ? reject(error) : resolve(rows))
          )
      );
      await new Promise<void>((resolve, reject) =>
        inspection.close((error) => (error ? reject(error) : resolve()))
      );
      assert.equal(page.page_size, 32768);
      const before = await head(store);
      const ids = await compact.search(vectors, 'movie', 12, before, bonuses);
      assert.ok(ids);
      const expected = await store.searchMany(
        vectors,
        { mediaType: 'movie' },
        12
      );
      assert.deepEqual(
        ids.map((group) => group.map(({ id, score }) => [String(id), score])),
        expected.map((group) =>
          group.map(({ document, score }) => [document.sourceId, score])
        )
      );
      const internal = store as unknown as {
        compactNeighbors?: CompactNeighbors;
        compactEligible: boolean;
        scanDense: (...args: unknown[]) => Promise<unknown>;
      };
      internal.compactNeighbors = compact;
      internal.compactEligible = true;
      const scan = internal.scanDense.bind(store);
      let fallbackScans = 0;
      internal.scanDense = async (...args) => {
        fallbackScans++;
        return scan(...args);
      };
      const integrated = await store.searchNeighbors(
        vectors,
        { mediaType: 'movie' },
        12
      );
      assert.equal(fallbackScans, 0);
      assert.deepEqual(integrated, expected);
      await store.upsert(doc(81), quantize([1, 0]));
      await store.remove('tmdb', 'movie', '2');
      const after = await head(store);
      assert.equal(
        await compact.search(vectors, 'movie', 12, after, bonuses),
        undefined
      );
      await compact.sync();
      const updated = await compact.search(
        vectors,
        'movie',
        12,
        after,
        bonuses
      );
      const fresh = await store.searchMany(vectors, { mediaType: 'movie' }, 12);
      assert.deepEqual(
        updated?.map((g) => g.map(({ id, score }) => [String(id), score])),
        fresh.map((g) =>
          g.map(({ document, score }) => [document.sourceId, score])
        )
      );
      assert.equal(
        await compact.search(vectors, 'movie', 12, before, bonuses),
        undefined
      );
      const writer = store as unknown as {
        run: (sql: string) => Promise<void>;
      };
      await writer.run(`WITH RECURSIVE changes(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM changes WHERE n<4100
      ) INSERT INTO smart_neighbor_changes(id) SELECT 1 FROM changes`);
      const expired = await head(store);
      assert.equal(
        await compact.search(vectors, 'movie', 12, expired, bonuses),
        undefined
      );
      await compact.sync();
      const rebuilt = await compact.search(
        vectors,
        'movie',
        12,
        expired,
        bonuses
      );
      assert.deepEqual(
        rebuilt?.map((g) => g.map(({ id, score }) => [String(id), score])),
        fresh.map((g) =>
          g.map(({ document, score }) => [document.sourceId, score])
        )
      );
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'merges a behind compact index with source changes without a full scan',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-overlay-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    const compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsertBatch(
        Array.from({ length: 100 }, (_, i) => ({
          document: doc(i + 1, i % 4 ? 'movie' : 'tv'),
          vector: quantize([1, (i + 1) / 100]),
        }))
      );
      await compact.sync();
      // Move rows both into and out of the shortlist, remove a row, and add
      // one that did not exist in the compact generation.
      await store.upsert({ ...doc(2), overview: 'Changed' }, quantize([0, 1]));
      await store.upsert({ ...doc(80), overview: 'Changed' }, quantize([1, 0]));
      await store.remove('tmdb', 'movie', '3');
      await store.upsert(doc(101), quantize([1, 0.01]));
      const vectors = [quantize([1, 0]), quantize([0.7, 0.3])];
      const filters = { mediaType: 'movie' as const };
      const expected = await store.searchMany(vectors, filters, 12);
      const internal = store as unknown as {
        compactNeighbors?: CompactNeighbors;
        compactEligible: boolean;
        scanDense: (...args: unknown[]) => Promise<unknown>;
      };
      internal.compactNeighbors = compact;
      internal.compactEligible = true;
      const scan = internal.scanDense.bind(store);
      let fullScans = 0;
      let targetedScans = 0;
      internal.scanDense = async (...args) => {
        if ((args[4] as { ids?: ReadonlySet<number> } | undefined)?.ids)
          targetedScans++;
        else fullScans++;
        return scan(...args);
      };
      const actual = await store.searchNeighbors(vectors, filters, 12);
      assert.deepEqual(actual, expected);
      assert.equal(fullScans, 0);
      assert.equal(targetedScans, 1);
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'merges a large update without overfetching or scanning the source catalog',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-bulk-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    const compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsertBatch(
        Array.from({ length: 240 }, (_, i) => ({
          document: doc(i + 1),
          vector: quantize([1, (i + 1) / 240]),
        }))
      );
      await compact.sync();
      // Keep the old generation pinned while simulating a background refresh.
      compact.schedule = () => undefined;
      await store.upsertBatch(
        Array.from({ length: 150 }, (_, i) => ({
          document: { ...doc(i + 1), overview: 'Changed' },
          vector: quantize([0, 1]),
        }))
      );
      const vectors = [quantize([1, 0]), quantize([0, 1])];
      const expected = await store.searchMany(vectors, {}, 25);
      const internal = store as unknown as {
        compactNeighbors?: CompactNeighbors;
        compactEligible: boolean;
        scanDense: (...args: unknown[]) => Promise<unknown>;
      };
      internal.compactNeighbors = compact;
      internal.compactEligible = true;
      const scan = internal.scanDense.bind(store);
      let fullScans = 0;
      internal.scanDense = async (...args) => {
        if (!(args[4] as { ids?: ReadonlySet<number> } | undefined)?.ids)
          fullScans++;
        return scan(...args);
      };
      assert.deepEqual(await store.searchNeighbors(vectors, {}, 25), expected);
      assert.equal(fullScans, 0);
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'rejects an overlay when a restored source has a different ancestor',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-fork-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    const compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsert(doc(1), quantize([1, 0]));
      await store.upsert(doc(2), quantize([0, 1]));
      await compact.sync();
      const internal = store as unknown as {
        compactNeighbors?: CompactNeighbors;
        compactEligible: boolean;
        run: (sql: string) => Promise<void>;
        scanDense: (...args: unknown[]) => Promise<unknown>;
      };
      // Model a restored history which reused the old sequence but diverged.
      await internal.run(`UPDATE smart_neighbor_lineage SET token='other history'
        WHERE seq=(SELECT MAX(seq) FROM smart_neighbor_changes)`);
      await store.upsert({ ...doc(2), overview: 'Changed' }, quantize([1, 0]));
      const vector = quantize([1, 0]);
      const expected = await store.searchMany([vector], {}, 2);
      internal.compactNeighbors = compact;
      internal.compactEligible = true;
      const scan = internal.scanDense.bind(store);
      let fullScans = 0;
      internal.scanDense = async (...args) => {
        if (!(args[4] as { ids?: ReadonlySet<number> } | undefined)?.ids)
          fullScans++;
        return scan(...args);
      };
      assert.deepEqual(await store.searchNeighbors([vector], {}, 2), expected);
      assert.equal(fullScans, 1);
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'rejects a compact generation after a restore reuses the same sequence',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-restore-'));
    const filename = path.join(directory, 'index.sqlite3');
    const checkpoint = path.join(directory, 'checkpoint.sqlite3');
    let store = new SmartStore(filename, extension);
    let compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsert(doc(1), quantize([1, 0]));
      await store.upsert(doc(2), quantize([0, 1]));
      await store.close();
      const checkpointDb = new sqlite3.Database(filename);
      await new Promise<void>((resolve, reject) =>
        checkpointDb.all<{ busy: number }>(
          'PRAGMA wal_checkpoint(TRUNCATE)',
          (error, rows) => {
            if (error) reject(error);
            else if (rows[0]?.busy)
              reject(new Error('Checkpoint remained busy'));
            else resolve();
          }
        )
      );
      await new Promise<void>((resolve, reject) =>
        checkpointDb.close((error) => (error ? reject(error) : resolve()))
      );
      await copyFile(filename, checkpoint);
      store = new SmartStore(filename, extension);
      await store.initialize();
      await store.upsert(
        { ...doc(1), overview: 'Changed first plot' },
        quantize([-1, 0])
      );
      await compact.sync();
      const first = await head(store);
      await compact.close();
      await store.close();
      await rm(`${filename}-wal`, { force: true });
      await rm(`${filename}-shm`, { force: true });
      await copyFile(checkpoint, filename);
      store = new SmartStore(filename, extension);
      compact = new CompactNeighbors(filename, extension!);
      await store.initialize();
      await store.upsert(
        { ...doc(2), overview: 'Changed second plot' },
        quantize([1, 0])
      );
      const second = await head(store);
      assert.equal(first.sequence, second.sequence);
      assert.notEqual(first.token, second.token);
      assert.equal(
        await compact.search([quantize([1, 0])], undefined, 2, second, bonuses),
        undefined
      );
      await compact.sync();
      const matches = await compact.search(
        [quantize([1, 0])],
        undefined,
        2,
        second,
        bonuses
      );
      assert.equal(matches?.[0][0].id, 2);
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('does not reuse saved neighbor scores when the sequence has a different lineage', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'neighbor-lineage-'));
  const store = new SmartStore(path.join(directory, 'index.sqlite3'));
  try {
    await store.initialize();
    await store.upsert(doc(1), quantize([1, 0]));
    const vector = quantize([1, 0]);
    await store.searchNeighbors([vector], {}, 1);
    const internal = store as unknown as {
      run: (sql: string) => Promise<void>;
    };
    await internal.run(`UPDATE smart_neighbor_lineage SET token='different'
      WHERE seq=(SELECT MAX(seq) FROM smart_neighbor_changes)`);
    let scans = 0;
    const matches = await store.searchNeighbors([vector], {}, 1, {
      fullScan: async (scan) => {
        scans++;
        return scan();
      },
    });
    assert.equal(scans, 1);
    assert.equal(matches[0][0].document.sourceId, '1');
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it(
  'never mixes compact snapshots while updates are synchronized',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-race-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    const compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsertBatch(
        Array.from({ length: 80 }, (_, i) => ({
          document: doc(i + 1),
          vector: quantize([1, (i + 1) / 80]),
        }))
      );
      await compact.sync();
      const vector = quantize([1, 0]);
      const oldHead = await head(store);
      const oldMatches = await compact.search(
        [vector],
        undefined,
        10,
        oldHead,
        bonuses
      );
      const racing = compact.search([vector], undefined, 10, oldHead, bonuses);
      await store.upsert(
        { ...doc(80), overview: 'New synopsis' },
        quantize([1, 0])
      );
      await compact.sync();
      const raced = await racing;
      if (raced) assert.deepEqual(raced, oldMatches);
      const newHead = await head(store);
      const fresh = await compact.search(
        [vector],
        undefined,
        10,
        newHead,
        bonuses
      );
      const expected = await store.searchMany([vector], {}, 10);
      assert.deepEqual(
        fresh?.[0].map(({ id, score }) => [String(id), score]),
        expected[0].map(({ document, score }) => [document.sourceId, score])
      );
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'rolls back a failed synchronization and can recover without changing the source',
  { skip: !extension || endianness() !== 'LE' },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-failure-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename, extension);
    let compact = new CompactNeighbors(filename, extension!);
    try {
      await store.initialize();
      await store.upsert(doc(1), quantize([1, 0]));
      await compact.sync();
      const before = await head(store);
      const vector = quantize([1, 0]);
      const oldMatches = await compact.search(
        [vector],
        undefined,
        1,
        before,
        bonuses
      );
      const sidecar = new sqlite3.Database(`${filename}.neighbors-v1.sqlite3`);
      const execute = (sql: string) =>
        new Promise<void>((resolve, reject) =>
          sidecar.run(sql, (error) => (error ? reject(error) : resolve()))
        );
      await execute(`CREATE TRIGGER block_test BEFORE INSERT ON vectors
        BEGIN SELECT RAISE(ABORT,'injected failure'); END`);
      await store.upsert(
        { ...doc(1), overview: 'Changed plot' },
        quantize([0, 1])
      );
      const after = await head(store);
      await assert.rejects(compact.sync(), /injected failure/);
      assert.deepEqual(
        await compact.search([vector], undefined, 1, before, bonuses),
        oldMatches
      );
      assert.equal(
        await compact.search([vector], undefined, 1, after, bonuses),
        undefined
      );
      await compact.close();
      await execute('DROP TRIGGER block_test');
      await new Promise<void>((resolve, reject) =>
        sidecar.close((error) => (error ? reject(error) : resolve()))
      );
      compact = new CompactNeighbors(filename, extension!);
      await compact.sync();
      const actual = await compact.search(
        [vector],
        undefined,
        1,
        after,
        bonuses
      );
      const expected = await store.searchMany([vector], {}, 1);
      assert.deepEqual(
        actual?.[0].map(({ id, score }) => [String(id), score]),
        expected[0].map(({ document, score }) => [document.sourceId, score])
      );
    } finally {
      await compact.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('does not modify an unrelated database at the derived-index path', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-unrelated-'));
  const filename = path.join(directory, 'index.sqlite3');
  const store = new SmartStore(filename);
  const compact = new CompactNeighbors(filename, extension ?? 'unused');
  const unrelated = new sqlite3.Database(`${filename}.neighbors-v1.sqlite3`);
  try {
    await store.initialize();
    await new Promise<void>((resolve, reject) =>
      unrelated.exec(
        "CREATE TABLE precious(value TEXT); INSERT INTO precious VALUES('preserve');",
        (error) => (error ? reject(error) : resolve())
      )
    );
    await assert.rejects(compact.sync(), /Unrecognized compact index/);
    const rows = await new Promise<{ value: string }[]>((resolve, reject) =>
      unrelated.all<{ value: string }>(
        'SELECT value FROM precious',
        (error, result) => (error ? reject(error) : resolve(result))
      )
    );
    assert.deepEqual(rows, [{ value: 'preserve' }]);
  } finally {
    await new Promise<void>((resolve) => unrelated.close(() => resolve()));
    await compact.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
