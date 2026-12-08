import { execFile } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'os';
import path from 'path';
import type sqlite3 from 'sqlite3';
import { promisify } from 'util';
import { SmartStore, documentHash } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const doc = (
  id: string,
  overrides: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId: id,
  mediaType: 'movie',
  title: `Film ${id}`,
  overview: 'A family adventure',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [12, 10751],
  voteAverage: 8,
  voteCount: 100,
  popularity: 2,
  card: { id: Number(id) },
  ...overrides,
});

type VersionTestInternals = {
  all: (
    sql: string,
    params?: (string | number)[],
    db?: unknown
  ) => Promise<unknown[]>;
  run: (
    sql: string,
    params?: (string | number | Buffer | null)[],
    db?: unknown
  ) => Promise<void>;
  lexicalTask?: Promise<void>;
};

const versionTestStore = async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-version-'));
  const filename = path.join(directory, 'store.sqlite3');
  const store = new SmartStore(filename);
  await store.initialize();
  store.pauseLexical();
  await (store as unknown as VersionTestInternals).lexicalTask;
  return { directory, filename, store };
};

it('tracks local and external document changes without invalidating on local lexical work', async () => {
  const { directory, filename, store } = await versionTestStore();
  let other: SmartStore | undefined;
  try {
    const initial = await store.documentVersion();
    assert.ok(initial);
    await store.setState('lexicalCursor', '1');
    const internal = store as unknown as VersionTestInternals;
    await internal.run(
      'INSERT INTO smart_fts(rowid, title, overview) VALUES (?, ?, ?)',
      [90, 'A', 'B']
    );
    assert.equal(await store.documentVersion(), initial);
    await store.upsertBatch([]);
    assert.equal(await store.documentVersion(), initial);
    await store.upsert(doc('1'), quantize([1, 0]));
    const inserted = await store.documentVersion();
    assert.notEqual(inserted, initial);
    await store.upsert(doc('1'), quantize([1, 0]));
    await store.remove('tmdb', 'movie', 'missing');
    assert.equal(await store.documentVersion(), inserted);
    await store.remove('tmdb', 'movie', '1');
    const deleted = await store.documentVersion();
    assert.notEqual(deleted, inserted);
    other = new SmartStore(filename);
    await other.upsert(doc('2'), quantize([1, 0]));
    const externalInsert = await store.documentVersion();
    assert.notEqual(externalInsert, deleted);
    await other.remove('tmdb', 'movie', '2');
    assert.notEqual(await store.documentVersion(), externalInsert);
  } finally {
    await other?.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses audience evidence to select close neighbors and refreshes on rating-only updates', async () => {
  const { directory, store } = await versionTestStore();
  const seed = quantize([1, 0]);
  try {
    await store.upsert(doc('1', { voteAverage: 4.5, voteCount: 1000 }), seed);
    await store.upsert(
      doc('2', { voteAverage: 8.6, voteCount: 1000 }),
      quantize([1, 0.19])
    );
    const nearest = async () =>
      (
        await store.searchNeighbors([seed], {}, 1, { preferAudience: true })
      )[0][0];
    const [usual] = await store.searchNeighbors([seed], {}, 1);
    assert.equal(usual[0].document.sourceId, '1');
    const rated = await nearest();
    assert.equal(rated.document.sourceId, '2');
    assert.ok(rated.score < 1);
    await store.upsert(doc('1', { voteAverage: 8.6, voteCount: 1000 }), seed);
    const exact = await nearest();
    assert.equal(exact.document.sourceId, '1');
    assert.equal(exact.score, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('filters and ranks text matches for a document without a vector', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const document = doc('79', {
      title: 'The Floating Lighthouse',
      overview: 'A lighthouse drifts into the open sea.',
      keywords: ['lighthouse'],
      mediaType: 'movie',
      genreIds: [14],
    });
    const internal = store as unknown as VersionTestInternals;
    await internal.run(
      `INSERT INTO smart_documents
        (source, sourceId, mediaType, language, year, voteAverage, voteCount, genres, hash, document)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        document.source,
        document.sourceId,
        document.mediaType,
        document.originalLanguage,
        document.year,
        document.voteAverage,
        document.voteCount,
        JSON.stringify(document.genreIds),
        documentHash(document),
        JSON.stringify(document),
      ]
    );
    assert.equal(
      await store.find('tmdb', 'movie', document.sourceId),
      undefined
    );
    const filters = { mediaType: 'movie' as const, genre: 14, minVotes: 10 };
    assert.deepEqual(
      (await store.searchLexical('lighthouse', filters)).map(
        ({ document }) => document.sourceId
      ),
      [document.sourceId]
    );
    assert.deepEqual(
      (await store.searchKeywords('lighthouse', filters)).map(
        ({ document }) => document.sourceId
      ),
      [document.sourceId]
    );
    await internal.run(
      'UPDATE smart_documents SET genres = ? WHERE sourceId = ?',
      ['[18]', document.sourceId]
    );
    assert.deepEqual(await store.searchLexical('lighthouse', filters), []);
    assert.deepEqual(await store.searchKeywords('lighthouse', filters), []);
  } finally {
    await store.close();
  }
});

it('keeps text postings intact across metadata updates and publishes changed text', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const document = doc('10', {
      overview: 'A festival in a small town',
      keywords: ['celebration'],
    });
    const vector = quantize([1, 0]);
    await store.upsert(document, vector);
    const internal = store as unknown as VersionTestInternals;
    const postings = () =>
      internal.all(
        'SELECT id, hex(block) AS page FROM smart_fts_data UNION ALL SELECT id, hex(block) FROM smart_keywords_data'
      );
    const before = await postings();
    await store.upsert({ ...document, voteAverage: 9 }, vector);
    assert.deepEqual(await postings(), before);
    assert.equal(
      (await store.searchLexical('festival'))[0].document.voteAverage,
      9
    );
    await store.upsert(
      {
        ...document,
        overview: 'A musician starts a band',
        keywords: ['orchestra'],
      },
      vector
    );
    assert.deepEqual(await store.searchLexical('festival'), []);
    assert.equal(
      (await store.searchLexical('musician'))[0].document.sourceId,
      '10'
    );
    assert.deepEqual(await store.searchKeywords('celebration'), []);
    assert.equal(
      (await store.searchKeywords('orchestra'))[0].document.sourceId,
      '10'
    );
  } finally {
    await store.close();
  }
});

it('hydrates authoritative keyword sidecars by full identity without changing stored data', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [
      doc('1', { keywords: ['old'] }),
      doc('2'),
      doc('3', { keywords: ['stale'] }),
      doc('4'),
      doc('1', { source: 'other', keywords: ['other provider'] }),
      doc('1', { mediaType: 'tv', keywords: ['tv genre'] }),
    ].map((document) => ({ document, vector }))
  );
  await store.setKeywords('tmdb', 'movie', '1', ['new theme']);
  await store.setKeywords('tmdb', 'movie', '2', ['previously missing']);
  await store.setKeywords('tmdb', 'movie', '3', []);
  const version = await store.documentVersion();
  const candidates = [
    doc('1', { keywords: ['old'] }),
    doc('1'),
    doc('2'),
    doc('3', { keywords: ['stale'] }),
    doc('4', { keywords: ['unverified'] }),
    doc('5', { keywords: ['unindexed'] }),
    doc('1', { source: 'other' }),
    doc('1', { mediaType: 'tv' }),
  ];
  await store.hydrateKeywords(candidates);
  assert.deepEqual(
    candidates.map(({ keywords }) => keywords),
    [
      ['new theme'],
      ['new theme'],
      ['previously missing'],
      [],
      ['unverified'],
      ['unindexed'],
      ['other provider'],
      ['tv genre'],
    ]
  );
  assert.equal(await store.documentVersion(), version);
  assert.deepEqual(
    (await store.find('tmdb', 'movie', '1'))?.document.keywords,
    ['new theme']
  );
});

it('batches and deduplicates keyword hydration, leaving candidates unchanged on cancellation', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  const candidates = Array.from({ length: 260 }, (_, index) =>
    doc(String(index + 1))
  );
  for (let offset = 0; offset < candidates.length; offset += 100)
    await store.upsertBatch(
      candidates.slice(offset, offset + 100).map((document) => ({
        document: { ...document, keywords: ['known'] },
        vector,
      }))
    );
  candidates.push(doc('1'));
  const internal = store as unknown as VersionTestInternals;
  const original = internal.all.bind(store);
  const sizes: number[] = [];
  internal.all = async (sql, params, db) => {
    if (sql.startsWith('WITH wanted(source, mediaType, sourceId)'))
      sizes.push((params?.length ?? 0) / 3);
    return original(sql, params, db);
  };
  await store.hydrateKeywords(candidates);
  assert.deepEqual(sizes, [250, 10]);
  assert.ok(candidates.every(({ keywords }) => keywords?.[0] === 'known'));

  const untouched = candidates.map((candidate) => ({
    ...candidate,
    keywords: ['before'],
  }));
  const controller = new AbortController();
  internal.all = async (sql, params, db) => {
    const result = await original(sql, params, db);
    if (sql.startsWith('WITH wanted(source, mediaType, sourceId)'))
      controller.abort();
    return result;
  };
  await assert.rejects(store.hydrateKeywords(untouched, controller.signal), {
    name: 'AbortError',
  });
  assert.ok(untouched.every(({ keywords }) => keywords?.[0] === 'before'));
});

it('withholds document versions throughout overlapping local writes, including failures', async () => {
  const { directory, store } = await versionTestStore();
  try {
    const before = await store.documentVersion();
    const internal = store as unknown as VersionTestInternals;
    const run = internal.run.bind(store);
    const releases: (() => void)[] = [];
    internal.run = async (...args) => {
      if (
        args[0].startsWith('WITH incoming(') ||
        args[0].startsWith('DELETE FROM smart_documents')
      )
        await new Promise<void>((resolve) => releases.push(resolve));
      return run(...args);
    };
    const first = store.upsert(doc('1'), quantize([1, 0]));
    const second = store.remove('tmdb', 'movie', '2');
    assert.equal(releases.length, 2);
    assert.equal(await store.documentVersion(), undefined);
    releases[0]();
    await first;
    assert.equal(await store.documentVersion(), undefined);
    releases[1]();
    await second;
    const after = await store.documentVersion();
    assert.notEqual(after, before);
    internal.run = run;
    await assert.rejects(
      store.upsert(
        doc('3', { source: null as unknown as string }),
        quantize([1, 0])
      ),
      /SQLITE_CONSTRAINT/
    );
    assert.notEqual(await store.documentVersion(), after);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects unsafe versions on a racing write, DB error, close, or reopen', async () => {
  const { directory, filename, store } = await versionTestStore();
  let reopened: SmartStore | undefined;
  let closed = false;
  try {
    const initial = await store.documentVersion();
    const internal = store as unknown as VersionTestInternals;
    const all = internal.all.bind(store);
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    internal.all = async (...args) => {
      const rows = await all(...args);
      if (args[0] === 'PRAGMA data_version') {
        entered();
        await gate;
      }
      return rows;
    };
    const racing = store.documentVersion();
    await started;
    await store.upsert(doc('1'), quantize([1, 0]));
    release();
    assert.equal(await racing, undefined);
    internal.all = async (...args) => {
      if (args[0] === 'PRAGMA data_version')
        throw new Error('Injected version read error');
      return all(...args);
    };
    await assert.rejects(
      store.documentVersion(),
      /Injected version read error/
    );
    internal.all = all;
    await store.close();
    closed = true;
    await assert.rejects(store.documentVersion(), /closing/);
    reopened = new SmartStore(filename);
    assert.notEqual(await reopened.documentVersion(), initial);
  } finally {
    if (!closed) await store.close();
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps scored vectors and documents consistent while the index changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-snapshot-'));
  const store = new SmartStore(path.join(directory, 'store.sqlite3'));
  try {
    await store.initialize();
    await store.upsert(
      doc('100', { title: 'Before update' }),
      quantize([1, 0])
    );
    await store.upsert(
      doc('101', { title: 'Before deletion' }),
      quantize([0.9, 0.1])
    );
    const internal = store as unknown as {
      all: (
        sql: string,
        params?: (string | number)[],
        db?: unknown
      ) => Promise<unknown[]>;
    };
    const original = internal.all.bind(store);
    let changed = false;
    internal.all = async (...args) => {
      const rows = await original(...args);
      if (!changed && args[0].startsWith('SELECT id, vector, voteCount')) {
        changed = true;
        await store.upsert(
          doc('100', { title: 'After update' }),
          quantize([-1, 0])
        );
        await store.remove('tmdb', 'movie', '101');
      }
      return rows;
    };
    const results = await store.search(quantize([1, 0]));
    assert.deepEqual(
      results.map((item) => item.document.title),
      ['Before update', 'Before deletion']
    );
    assert.equal(
      (await store.find('tmdb', 'movie', '100'))?.document.title,
      'After update'
    );
    assert.equal(await store.find('tmdb', 'movie', '101'), undefined);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('updates exact reusable neighbor pools from changed rows and rebuilds when history expires', async () => {
  const { directory, filename, store } = await versionTestStore();
  const other = new SmartStore(filename);
  try {
    const internal = store as unknown as VersionTestInternals;
    const scanPlans: ('full' | 'subset')[] = [];
    const all = internal.all.bind(store);
    internal.all = async (...args) => {
      if (args[0].startsWith('SELECT id, vector, voteCount')) {
        scanPlans.push(args[0].includes('id IN') ? 'subset' : 'full');
      }
      return all(...args);
    };
    await store.upsertBatch(
      Array.from({ length: 64 }, (_, i) => ({
        document: doc(String(i + 1)),
        vector: quantize([1, (i + 1) / 64]),
      }))
    );
    const vectors = [quantize([1, 0]), quantize([-1, 0])];
    const filters = { language: 'en', genre: 12 };
    const limit = 3;
    const cached = () => store.searchNeighbors(vectors, filters, limit);
    const fresh = () => store.searchMany(vectors, filters, limit);

    assert.deepEqual(await cached(), await fresh());
    scanPlans.length = 0;
    await cached();
    assert.equal(scanPlans.length, 0);

    await other.upsert(doc('70'), quantize([1, 0]));
    const afterInsert = await cached();
    assert.equal(afterInsert[0][0].document.sourceId, '70');
    assert.ok(scanPlans.includes('subset'));
    assert.ok(!scanPlans.includes('full'));
    assert.deepEqual(afterInsert, await fresh());

    scanPlans.length = 0;
    await other.upsert(doc('70', { title: 'Changed' }), quantize([1, 0]));
    await other.remove('tmdb', 'movie', '1');
    const afterUpdate = await cached();
    assert.equal(afterUpdate[0][0].document.title, 'Changed');
    assert.ok(!scanPlans.includes('full'));
    assert.deepEqual(afterUpdate, await fresh());

    await store.upsert(doc('71'), quantize([-1, 0]));
    await store.remove('tmdb', 'movie', '70');
    await internal.run(
      'DELETE FROM smart_neighbor_changes WHERE seq < (SELECT MAX(seq) FROM smart_neighbor_changes)'
    );
    scanPlans.length = 0;
    const refreshed = await cached();
    assert.ok(scanPlans.includes('full'));
    assert.deepEqual(refreshed, await fresh());
  } finally {
    await other.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reuses saved exact neighbors after restart and reconciles newer catalog changes', async () => {
  const { directory, filename, store } = await versionTestStore();
  const observer = new SmartStore(filename);
  const resumed = new SmartStore(filename);
  const vectors = [quantize([1, 0]), quantize([0, 1])];
  const filter = { language: 'en' };
  const plans: string[] = [];
  try {
    await store.upsertBatch(
      Array.from({ length: 40 }, (_, i) => ({
        document: doc(String(i + 1)),
        vector: quantize([1, (i + 4) / 41]),
      }))
    );
    await store.searchNeighbors(vectors, filter, 6);
    await store.close();
    await observer.upsert(doc('45'), quantize([0, 1]));
    await observer.remove('tmdb', 'movie', '40');
    await resumed.initialize();
    const internal = resumed as unknown as VersionTestInternals;
    const original = internal.all.bind(resumed);
    internal.all = async (...args) => {
      if (args[0].startsWith('SELECT id, vector, voteCount'))
        plans.push(args[0].includes('id IN') ? 'delta' : 'full');
      return original(...args);
    };
    const actual = await resumed.searchNeighbors(vectors, filter, 6);
    assert.ok(plans.length && plans.every((plan) => plan === 'delta'));
    assert.equal(actual[1][0].document.sourceId, '45');
    assert.deepEqual(actual, await resumed.searchMany(vectors, filter, 6));
  } finally {
    await store.close().catch(() => undefined);
    await observer.close();
    await resumed.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps exact neighbor scores across metadata-only updates while returning fresh documents', async () => {
  const { directory, filename, store } = await versionTestStore();
  const other = new SmartStore(filename);
  const vector = quantize([1, 0]);
  let scans = 0;
  const options = {
    fullScan: async (
      scan: () => Promise<{ id: number; score: number }[][]>
    ) => {
      scans++;
      return scan();
    },
  };
  try {
    const items = Array.from({ length: 60 }, (_, index) => ({
      document: doc(String(index + 1)),
      vector: quantize([1, index / 60]),
    }));
    await store.upsertBatch(items);
    const before = await store.searchNeighbors([vector], {}, 8, options);
    assert.equal(scans, 1);
    await other.upsertBatch(
      items.map(({ document, vector: embedding }) => ({
        document: { ...document, title: `Updated ${document.sourceId}` },
        vector: embedding,
      }))
    );
    const after = await store.searchNeighbors([vector], {}, 8, options);
    assert.equal(scans, 1);
    assert.deepEqual(
      after[0].map(({ document, score }) => [document.sourceId, score]),
      before[0].map(({ document, score }) => [document.sourceId, score])
    );
    assert.equal(after[0][0].document.title, 'Updated 1');
    assert.deepEqual(after, await store.searchMany([vector], {}, 8));

    // A scoring or filter change still invalidates the relevant shortlist.
    await other.upsert(doc('60', { voteCount: 1000 }), quantize([1, 0]));
    assert.deepEqual(
      await store.searchNeighbors([vector], {}, 8, options),
      await store.searchMany([vector], {}, 8)
    );

    const filters = {
      mediaType: 'movie' as const,
      language: 'en',
      yearFrom: 2020,
      minRating: 7,
      minVotes: 20,
      genre: 12,
    };
    await store.searchNeighbors([vector], filters, 8, options);
    for (const changes of [
      { originalLanguage: 'fr' },
      { year: 1990 },
      { voteAverage: 2 },
      { voteCount: 1 },
      { genreIds: [18] },
    ]) {
      await other.upsert(doc('1', changes), vector);
      assert.deepEqual(
        await store.searchNeighbors([vector], filters, 8, options),
        await store.searchMany([vector], filters, 8)
      );
    }
  } finally {
    await other.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('upgrades an existing neighbor trigger without rebuilding the index', async () => {
  const { directory, filename, store } = await versionTestStore();
  const resumed = new SmartStore(filename);
  const vector = quantize([1, 0]);
  let closed = false;
  try {
    await store.upsert(doc('1'), vector);
    await store.searchNeighbors([vector], {}, 1);
    const internal = store as unknown as VersionTestInternals;
    await internal.run('DROP TRIGGER smart_neighbors_update');
    await internal.run(`CREATE TRIGGER smart_neighbors_update AFTER UPDATE ON smart_documents
      BEGIN INSERT INTO smart_neighbor_changes(id) VALUES (new.id); END`);
    await store.close();
    closed = true;

    await resumed.initialize();
    await resumed.upsert(doc('1', { title: 'Fresh metadata' }), vector);
    let scans = 0;
    const results = await resumed.searchNeighbors([vector], {}, 1, {
      fullScan: async (scan) => {
        scans++;
        return scan();
      },
    });
    assert.equal(scans, 0);
    assert.equal(results[0][0].document.title, 'Fresh metadata');
  } finally {
    if (!closed) await store.close();
    await resumed.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('shares one retained scan between a concurrent shelf and expanded browse list', async () => {
  const { directory, store } = await versionTestStore();
  let scans = 0;
  try {
    await store.upsertBatch(
      Array.from({ length: 34 }, (_, index) => ({
        document: doc(String(index + 1)),
        vector: quantize([1, (index + 1) / 34]),
      }))
    );
    const videos = [quantize([1, 0])];
    const options = {
      retain: 20,
      fullScan: async (
        scan: () => Promise<{ id: number; score: number }[][]>
      ) => {
        scans++;
        return scan();
      },
    };
    const [shelf, browse] = await Promise.all([
      store.searchNeighbors(videos, {}, 6, options),
      store.searchNeighbors(videos, {}, 20, options),
    ]);
    assert.equal(scans, 1);
    assert.equal(browse[0].length, 20);
    assert.deepEqual(shelf[0], browse[0].slice(0, 6));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('searches a transient in-memory index without a second connection', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    await store.upsert(doc('100'), quantize([1, 0]));
    assert.equal(
      (await store.search(quantize([1, 0])))[0].document.sourceId,
      '100'
    );
  } finally {
    await store.close();
  }
});

it('keeps stable ties and all results when the shortlist needs multiple fetches', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-ties-'));
  const store = new SmartStore(path.join(directory, 'store.sqlite3'));
  try {
    await store.initialize();
    for (let start = 0; start < 610; start += 100) {
      await store.upsertBatch(
        Array.from({ length: Math.min(100, 610 - start) }, (_, offset) => ({
          document: doc(String(start + offset), { voteCount: 0 }),
          vector: quantize([1, 0]),
        }))
      );
    }
    const matches = await store.search(quantize([1, 0]), {}, 605);
    assert.equal(matches.length, 605);
    assert.deepEqual(
      matches.map(({ document }) => document.sourceId),
      Array.from({ length: 605 }, (_, index) => String(index))
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('waits for an active search snapshot to close before shutting down', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-close-'));
  const store = new SmartStore(path.join(directory, 'store.sqlite3'));
  try {
    await store.initialize();
    await store.upsert(doc('100'), quantize([1, 0]));
    const internal = store as unknown as {
      all: (
        sql: string,
        params?: (string | number)[],
        db?: unknown
      ) => Promise<unknown[]>;
    };
    const original = internal.all.bind(store);
    let signalStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    internal.all = async (...args) => {
      if (args[0].startsWith('SELECT id, vector, voteCount')) {
        signalStarted();
        await gate;
      }
      return original(...args);
    };
    const search = store.search(quantize([1, 0]));
    await started;
    let closed = false;
    const shutdown = store.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    release();
    assert.equal((await search)[0].document.sourceId, '100');
    await shutdown;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('releases its read transaction when loading a shortlisted document fails', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-error-'));
  const store = new SmartStore(path.join(directory, 'store.sqlite3'));
  try {
    await store.initialize();
    await store.upsert(doc('100'), quantize([1, 0]));
    const internal = store as unknown as {
      all: (
        sql: string,
        params?: (string | number)[],
        db?: unknown
      ) => Promise<unknown[]>;
      lexicalTask?: Promise<void>;
    };
    store.pauseLexical();
    await internal.lexicalTask;
    const original = internal.all.bind(store);
    internal.all = async (...args) => {
      if (
        args[0].startsWith(
          'SELECT d.id, d.document FROM smart_documents d WHERE d.id IN'
        )
      )
        throw new Error('Injected shortlist read error');
      return original(...args);
    };
    await assert.rejects(
      store.search(quantize([1, 0])),
      /Injected shortlist read error/
    );
    await store.upsert(
      doc('100', { title: 'Updated after failure' }),
      quantize([1, 0])
    );
    const checkpoint = (await original('PRAGMA wal_checkpoint(TRUNCATE)')) as {
      busy: number;
    }[];
    assert.equal(checkpoint[0].busy, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports an inaccessible snapshot without an unhandled SQLite error', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-open-error-'));
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const { SmartStore } = require('./server/lib/smartSearch/store');
    (async () => {
      const file = process.argv[1];
      const store = new SmartStore(file);
      await store.initialize();
      store.pauseLexical();
      await store.lexicalTask;
      await fs.rename(file, file + '.moved');
      await assert.rejects(store.search(Buffer.from([1])), /SQLITE_CANTOPEN/);
      await store.close();
      console.log('handled');
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  try {
    const result = await promisify(execFile)(
      process.execPath,
      [
        '-r',
        'ts-node/register',
        '-r',
        'tsconfig-paths/register',
        '-e',
        script,
        path.join(directory, 'store.sqlite3'),
      ],
      { cwd: process.cwd(), timeout: 15000 }
    );
    assert.match(result.stdout, /handled/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reuses one dense reader after rollback and discards it after a failed reset', async () => {
  const { directory, store } = await versionTestStore();
  const methods = store as unknown as VersionTestInternals;
  const run = methods.run.bind(store);
  const readers: unknown[] = [];
  let failReset = false;
  methods.run = async (sql, params, connection) => {
    if (sql === 'BEGIN') readers.push(connection);
    if (sql === 'ROLLBACK' && failReset) {
      failReset = false;
      throw new Error('Unable to reset fixture reader');
    }
    return run(sql, params, connection);
  };
  try {
    const vector = quantize([1, 0]);
    await store.upsert(doc('1'), vector);
    assert.equal((await store.search(vector))[0]?.document.title, 'Film 1');

    await store.upsert(doc('1', { title: 'Committed title' }), vector);
    failReset = true;
    assert.equal(
      (await store.search(vector))[0]?.document.title,
      'Committed title'
    );
    assert.equal(readers[0], readers[1]);

    assert.equal(
      (await store.search(vector))[0]?.document.title,
      'Committed title'
    );
    assert.notEqual(readers[1], readers[2]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('smart search index', () => {
  let store: SmartStore;
  let directory: string;
  before(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'seerr-smart-'));
    store = new SmartStore(path.join(directory, 'index.sqlite'));
    await store.initialize();
  });
  after(async () => {
    await store.close();
    await rm(directory, { recursive: true });
  });
  it('stores, ranks and filters media without mixing providers', async () => {
    await store.upsert(doc('1'), quantize([1, 0]));
    await store.upsert(
      doc('2', {
        mediaType: 'tv',
        originalLanguage: 'ja',
        year: 2010,
        voteAverage: 6,
        genreIds: [35],
      }),
      quantize([0.9, 0.1])
    );
    await store.upsert(
      doc('1', { source: 'other', voteCount: 2 }),
      quantize([0.5, 0.5])
    );
    assert.equal(await store.count(), 3);
    assert.deepEqual(
      (
        await store.search(quantize([1, 0]), {
          mediaType: 'movie',
          yearFrom: 2019,
          minRating: 7,
          minVotes: 10,
          genre: 12,
        })
      ).map((item) => item.document.sourceId),
      ['1']
    );
    assert.deepEqual(
      (await store.search(quantize([1, 0]), { language: 'ja' })).map(
        (item) => item.document.sourceId
      ),
      ['2']
    );
    assert.equal(
      (await store.find('other', 'movie', '1'))?.document.source,
      'other'
    );
  });
  it('uses audience evidence only to break close semantic ties', async () => {
    await store.upsert(
      doc('10', { originalLanguage: 'de', voteCount: 0 }),
      quantize([1, 0])
    );
    await store.upsert(
      doc('11', { originalLanguage: 'de', voteCount: 1000 }),
      quantize([1, 0.1])
    );
    await store.upsert(
      doc('12', { originalLanguage: 'de', voteCount: 1000 }),
      quantize([0.8, 0.6])
    );
    const matches = await store.search(quantize([1, 0]), { language: 'de' });
    assert.deepEqual(
      matches.map((match) => match.document.sourceId),
      ['11', '10', '12']
    );
    assert.ok(matches[0].score < matches[1].score);
  });

  it('does not re-embed for changes to ratings or cards', async () => {
    const original = doc('1');
    const update = doc('1', { voteAverage: 9, card: { id: 1, updated: true } });
    assert.equal(documentHash(original), documentHash(update));
    assert.notEqual(
      documentHash(original),
      documentHash(doc('1', { overview: 'A crime mystery' }))
    );
    await store.upsertBatch([{ document: update, vector: quantize([1, 0]) }]);
    assert.equal(
      (await store.find('tmdb', 'movie', '1'))?.document.voteAverage,
      9
    );
    await store.setState('cursor', 'checkpoint');
    assert.equal(await store.getState('cursor'), 'checkpoint');
  });
});

it('indexes lexical metadata without changing embeddings, and keeps it updated', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-lexical-'));
  const store = new SmartStore(path.join(directory, 'store.sqlite3'));
  try {
    await store.initialize();
    const vector = quantize([1, 0]);
    await store.upsert(
      doc('22', {
        title: 'The Barber',
        overview: 'A barber pursues a murderer',
      }),
      vector
    );
    assert.equal(
      (await store.searchLexical('barber murder'))[0]?.document.sourceId,
      '22'
    );
    assert.deepEqual((await store.find('tmdb', 'movie', '22'))?.vector, vector);
    await store.upsert(
      doc('22', { title: 'New Title', overview: 'A voyage to the stars' }),
      vector
    );
    assert.equal((await store.searchLexical('barber')).length, 0);
    assert.equal(
      (await store.searchLexical('voyage'))[0]?.document.sourceId,
      '22'
    );
    await store.remove('tmdb', 'movie', '22');
    assert.equal((await store.searchLexical('voyage')).length, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('finds language-filtered text matches even when a title has no embedding', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const vector = quantize([1, 0]);
    await store.upsertBatch([
      {
        document: doc('1', {
          originalLanguage: 'ko',
          overview: 'A murder mystery',
        }),
        vector,
      },
      {
        document: doc('2', {
          originalLanguage: 'ko',
          overview: 'A murder mystery',
          voteCount: 5,
          year: 2010,
        }),
        vector,
      },
      {
        document: doc('3', {
          originalLanguage: 'ja',
          overview: 'A murder mystery',
        }),
        vector,
      },
      {
        document: doc('4', {
          originalLanguage: 'ko',
          overview: 'A murder mystery',
          genreIds: [35],
        }),
        vector,
      },
      {
        document: doc('5', {
          mediaType: 'tv',
          originalLanguage: 'ko',
          overview: 'A murder mystery',
          year: 2019,
        }),
        vector,
      },
    ]);
    const internal = store as unknown as VersionTestInternals & {
      readSearchRows: (
        sql: string,
        params: (string | number)[],
        signal?: AbortSignal
      ) => Promise<unknown[]>;
    };
    await internal.run(
      "DELETE FROM smart_vectors WHERE id = (SELECT id FROM smart_documents WHERE sourceId = '1')"
    );
    const readSearchRows = internal.readSearchRows.bind(store);
    let plan: string[] = [];
    internal.readSearchRows = async (sql, params, signal) => {
      plan = (
        (await internal.all(`EXPLAIN QUERY PLAN ${sql}`, params)) as {
          detail: string;
        }[]
      ).map(({ detail }) => detail);
      return readSearchRows(sql, params, signal);
    };
    const ids = (results: Awaited<ReturnType<SmartStore['searchLexical']>>) =>
      results.map(({ document }) => document.sourceId);
    assert.deepEqual(
      ids(await store.searchLexical('murder', { language: 'ko' })),
      ['1', '2', '4', '5']
    );
    assert.deepEqual(
      ids(
        await store.searchLexical('murder', {
          language: 'ko',
          minVotes: 10,
          genre: 12,
        })
      ),
      ['1', '5']
    );
    const eligible = plan.findIndex((detail) =>
      detail.includes('SEARCH eligible')
    );
    const document = plan.findIndex((detail) => detail.includes('SEARCH d '));
    assert.ok(
      eligible >= 0 && document > eligible,
      `Unexpected search plan: ${plan.join('; ')}`
    );
    assert.ok(plan[eligible].includes('smart_document_language'));
    assert.deepEqual(
      ids(
        await store.searchLexical('murder', { language: 'ja', minVotes: 100 })
      ),
      ['3']
    );
    assert.deepEqual(
      ids(
        await store.searchLexical('murder', {
          language: 'ko',
          mediaType: 'movie',
          yearFrom: 2018,
          yearTo: 2022,
          genre: 12,
        })
      ),
      ['1']
    );
    assert.ok(plan.some((detail) => detail.includes('smart_filters')));
    assert.deepEqual(
      ids(
        await store.searchLexical('murder', {
          language: 'ko',
          yearFrom: 2018,
          yearTo: 2022,
          genre: 12,
        })
      ),
      ['1', '5']
    );
    assert.ok(plan.some((detail) => detail.includes('smart_filters')));
  } finally {
    await store.close();
  }
});

it('uses covering metadata for selective lexical search with the same filter and tie order', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-fts-cover-'));
  const filename = path.join(directory, 'store.sqlite3');
  const portable = new SmartStore(filename, '');
  const covered = new SmartStore(filename, 'unused-for-lexical-ranking');
  const vector = quantize([1, 0]);
  const series = (id: string, overrides: Partial<SmartDocument> = {}) =>
    doc(id, {
      mediaType: 'tv',
      title: 'A risky heist',
      overview: 'A thief races through the city.',
      ...overrides,
    });
  const filters = {
    mediaType: 'tv' as const,
    language: 'en',
    yearFrom: 2010,
    yearTo: 2025,
    minRating: 7,
    minVotes: 100,
    genre: 12,
  };
  try {
    await portable.initialize();
    await portable.upsertBatch(
      [
        series('99'),
        series('1'),
        series('2', { genreIds: [35] }),
        series('3', { voteCount: 99 }),
        series('4', { mediaType: 'movie' }),
        series('5', { originalLanguage: 'ko' }),
        series('6', { year: 2026 }),
        series('7', { voteAverage: 6 }),
        series('8'),
      ].map((document) => ({ document, vector }))
    );
    await covered.initialize();
    const baseline = await portable.searchLexical('heist city', filters, 2);
    const optimized = await covered.searchLexical('heist city', filters, 2);
    assert.deepEqual(optimized, baseline);
    assert.deepEqual(
      optimized.map(({ document }) => document.sourceId),
      ['99', '1']
    );
    assert.equal(optimized[0].score, optimized[1].score);
  } finally {
    await Promise.all([portable.close(), covered.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

it('finds plot neighbors with several distinctive terms and preserves media filters', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const seed = doc('1', {
      overview: 'A conglomerate wrestles with succession.',
    });
    const vector = quantize([1, 0]);
    await store.upsertBatch([
      { document: seed, vector },
      {
        document: doc('2', {
          overview: 'The conglomerate faces a succession crisis.',
        }),
        vector,
      },
      {
        document: doc('3', { overview: 'A conglomerate runs an airport.' }),
        vector,
      },
      {
        document: doc('4', {
          overview: 'A conglomerate plans its succession.',
          mediaType: 'tv',
        }),
        vector,
      },
    ]);
    const matches = await store.searchRelatedPlots(seed, {});
    assert.deepEqual(matches.map(({ document }) => document.sourceId).sort(), [
      '2',
      '4',
    ]);
    const movies = await store.searchRelatedPlots(seed, { mediaType: 'movie' });
    assert.deepEqual(
      movies.map(({ document }) => document.sourceId),
      ['2']
    );
    const tv = await store.searchRelatedPlots(seed, { mediaType: 'tv' });
    assert.deepEqual(
      tv.map(({ document }) => document.sourceId),
      ['4']
    );
  } finally {
    await store.close();
  }
});

it('counts singular and plural as one shared plot concept while retaining both variants', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = doc('1', {
    overview: 'A bureaucrat and bureaucrats manage a hospital.',
  });
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [
      seed,
      doc('2', { overview: 'A bureaucrat confronts bureaucrats.' }),
      doc('3', { overview: 'A bureaucrat manages a hospital.' }),
      doc('4', { overview: 'The bureaucrats manage a hospital.' }),
    ].map((document) => ({ document, vector }))
  );
  const matches = await store.searchRelatedPlots(seed, {});
  assert.deepEqual(matches.map(({ document }) => document.sourceId).sort(), [
    '3',
    '4',
  ]);
});

it('keeps a ninth distinct plot concept when two earlier terms are plural variants', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  const words = [
    'alpha',
    'bravo',
    'bureaucrat',
    'bureaucrats',
    'charlie',
    'delta',
    'echo',
    'hotel',
    'india',
    'juliet',
    'kilo',
  ];
  const seed = doc('1', { overview: words.join(' ') });
  await store.upsertBatch(
    [
      seed,
      doc('2', { overview: 'bureaucrat juliet' }),
      ...words
        .filter((word) => word !== 'bureaucrat' && word !== 'juliet')
        .map((word, index) => doc(String(index + 10), { overview: word })),
    ].map((document) => ({ document, vector }))
  );
  assert.deepEqual(
    (await store.searchRelatedPlots(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
});

it('keeps plot results and ordering when the covering metadata index is unavailable', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  const seed = doc('1', {
    overview: 'A conglomerate faces a succession crisis.',
  });
  await store.upsertBatch(
    [
      seed,
      doc('2', { overview: 'A conglomerate faces a succession crisis.' }),
      doc('3', { overview: 'A conglomerate confronts a succession dispute.' }),
      doc('4', {
        overview: 'A conglomerate has a succession dispute.',
        voteCount: 2,
      }),
      doc('5', {
        overview: 'A conglomerate has a succession dispute.',
        source: 'imdb',
      }),
    ].map((document) => ({ document, vector }))
  );
  const summarize = async () =>
    (await store.searchRelatedPlots(seed, {})).map(({ document, score }) => [
      document.sourceId,
      score,
    ]);
  const indexed = await summarize();
  assert.deepEqual(
    indexed.map(([id]) => id),
    ['2', '3']
  );
  const internal = store as unknown as {
    relatedMetadataAvailable: boolean;
    run(sql: string): Promise<number>;
  };
  assert.equal(internal.relatedMetadataAvailable, true);
  await internal.run('DROP INDEX smart_related_metadata');
  internal.relatedMetadataAvailable = false;
  assert.deepEqual(await summarize(), indexed);
});

it('finds whole multilingual plot terms that SQLite splits into fragments', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = doc('1', { overview: 'தமிழ் சினிமா' });
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [
      seed,
      doc('2', { overview: 'தமிழ் சினிமா' }),
      doc('3', { overview: 'தம ழ ச ன ம' }),
    ].map((document) => ({ document, vector }))
  );
  await store.upsertBatch(
    Array.from({ length: 220 }, (_, index) => ({
      document: doc(String(index + 10), {
        overview: index < 110 ? 'தம ழ' : 'ச ன ம',
      }),
      vector,
    }))
  );
  assert.deepEqual(
    (await store.searchRelatedPlots(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
});

it('continues past multilingual plot fragments in filtered and unfiltered searches', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    Array.from({ length: 400 }, (_, index) => ({
      document: doc(String(index + 10), { overview: 'தம ழ ச ன ம' }),
      vector,
    }))
  );
  const seed = doc('1', { overview: 'தமிழ் சினிமா' });
  await store.upsertBatch(
    [seed, doc('2', { overview: 'தமிழ் சினிமா' })].map((document) => ({
      document,
      vector,
    }))
  );
  for (const filters of [{}, { mediaType: 'movie' as const }]) {
    assert.deepEqual(
      (await store.searchRelatedPlots(seed, filters)).map(
        ({ document }) => document.sourceId
      ),
      ['2']
    );
  }
  const internal = store as unknown as {
    relatedMetadataAvailable: boolean;
    run(sql: string): Promise<number>;
  };
  await internal.run('DROP INDEX smart_related_metadata');
  internal.relatedMetadataAvailable = false;
  assert.deepEqual(
    (await store.searchRelatedPlots(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
});

it('counts non-displayed shared themes from the keyword index', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = doc('1');
  await store.upsertBatch(
    [seed, doc('2')].map((document) => ({
      document,
      vector: quantize([1, 0]),
    }))
  );
  const tags = [
    'family business',
    'banker',
    'based on comic',
    'chicago, illinois',
  ];
  await store.setKeywords('tmdb', 'movie', '1', tags);
  await store.setKeywords('tmdb', 'movie', '2', tags);
  const matches = await store.searchRelatedKeywords(seed, {});
  assert.equal(matches[0]?.document.sourceId, '2');
  assert.equal(matches[0]?.sharedThemeCount, 2);
  assert.ok(matches[0]?.topics?.includes('family business'));
  assert.ok(!matches[0]?.topics?.includes('banker'));
});

it('verifies whole shared themes and applies language, votes and source filters', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = doc('1', { keywords: ['family business', 'political satire'] });
  await store.upsertBatch(
    [
      seed,
      doc('2', {
        keywords: ['Family Business', 'political satire'],
        originalLanguage: 'ko',
      }),
      doc('3', {
        keywords: ['family secret', 'business school'],
        originalLanguage: 'ko',
      }),
      doc('4', { keywords: ['family business'], originalLanguage: 'fr' }),
      doc('5', {
        keywords: ['political satire'],
        originalLanguage: 'ko',
        voteCount: 4,
      }),
      doc('6', {
        keywords: ['family business'],
        originalLanguage: 'ko',
        source: 'other',
      }),
    ].map((document) => ({ document, vector: quantize([1, 0]) }))
  );
  const matches = await store.searchRelatedKeywords(seed, { language: 'ko' });
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['2']
  );
  assert.deepEqual(
    new Set(matches[0].topics),
    new Set(['family business', 'political satire'])
  );
});

it('uses stemmed keyword frequencies to retain distinctive compound themes', async (t) => {
  const { directory, store } = await versionTestStore();
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const seed = doc('1', {
    keywords: ['lapd', 'criminal consultant', 'playful'],
  });
  const consultant = doc('2', {
    keywords: ['criminal consultant', 'playful'],
    voteCount: 500,
  });
  const broad = Array.from({ length: 35 }, (_, index) =>
    doc(String(index + 3), { keywords: ['lapd'], voteCount: 100 })
  );
  await store.upsertBatch(
    [seed, consultant, ...broad].map((document) => ({
      document,
      vector: quantize([1, 0]),
    }))
  );
  const matches = await store.searchRelatedKeywords(seed, {});
  const match = matches.find(({ document }) => document.sourceId === '2');
  assert.ok(match, 'a specific consultant story survives the 28-title limit');
  assert.deepEqual(match.topics, ['criminal consultant']);
  assert.equal(matches[0].document.sourceId, '2');
  assert.deepEqual(
    (await store.searchRelatedKeywords(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    matches.map(({ document }) => document.sourceId)
  );
});

it('keeps simultaneous in-memory keyword searches isolated', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const detective = doc('1', { keywords: ['criminal consultant'] });
  const coach = doc('2', { keywords: ['football coach'] });
  await store.upsertBatch(
    [
      detective,
      coach,
      doc('3', { keywords: ['criminal consultant'] }),
      doc('4', { keywords: ['football coach'] }),
    ].map((document) => ({ document, vector: quantize([1, 0]) }))
  );
  const [matches, search] = await Promise.all([
    Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.searchRelatedKeywords(index % 2 ? coach : detective, {})
      )
    ),
    store.searchKeywords('football'),
  ]);
  assert.deepEqual(
    matches.map((list) => list.map(({ document }) => document.sourceId)),
    Array.from({ length: 8 }, (_, index) => [index % 2 ? '4' : '3'])
  );
  assert.deepEqual(search.map(({ document }) => document.sourceId).sort(), [
    '2',
    '4',
  ]);
});

it('cancels a queued tokenizer without letting the next search overtake', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await store.upsert(doc('1', { keywords: ['football'] }), quantize([1, 0]));
  let release: () => void = () => undefined;
  (
    store as unknown as { keywordTokenization: Promise<void> }
  ).keywordTokenization = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const cancelled = store.searchKeywords('football', {}, 10, controller.signal);
  let completed = false;
  const next = store.searchKeywords('football').then((matches) => {
    completed = true;
    return matches;
  });
  try {
    controller.abort(new Error('Cancelled while waiting'));
    await Promise.race([
      assert.rejects(cancelled, /Cancelled while waiting/),
      delay(300).then(() => {
        throw new Error('Cancellation did not finish');
      }),
    ]);
    await delay(20);
    assert.equal(completed, false);
    release();
    assert.deepEqual(
      (await next).map(({ document }) => document.sourceId),
      ['1']
    );
  } finally {
    release();
    await next.catch(() => undefined);
  }
});

it('matches a multi-token Tamil keyword even when one token is common', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = doc('1', { keywords: ['தமிழ்'] });
  const match = doc('2', { keywords: ['தமிழ்'] });
  const fragments = doc('99999', { keywords: ['தம', 'ழ'] });
  const english = doc('99998', { keywords: ['running'] });
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [seed, match, fragments, english].map((document) => ({ document, vector }))
  );
  assert.deepEqual(
    (await store.searchRelatedKeywords(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
  assert.deepEqual(
    (await store.searchKeywords('தமிழ்'))
      .map(({ document }) => document.sourceId)
      .sort(),
    ['1', '2']
  );
  assert.deepEqual(
    (await store.searchKeywords('தமிழ் runs'))
      .map(({ document }) => document.sourceId)
      .sort(),
    ['1', '2', '99998']
  );
  for (let offset = 0; offset < 1600; offset += 100)
    await store.upsertBatch(
      Array.from({ length: 200 }, (_, index) => ({
        document: doc(String(offset * 2 + index + 3), {
          keywords: [index < 100 ? 'ழ' : 'தம'],
        }),
        vector,
      }))
    );
  assert.deepEqual(
    (await store.searchRelatedKeywords(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
});

it('continues past fragment-only matches to find whole multilingual words', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const vector = quantize([1, 0]);
  for (let offset = 0; offset < 1100; offset += 100)
    await store.upsertBatch(
      Array.from({ length: 100 }, (_, index) => ({
        document: doc(String(offset + index + 10), { keywords: ['தம', 'ழ'] }),
        vector,
      }))
    );
  const seed = doc('1', { keywords: ['தமிழ்'] });
  const match = doc('2', { keywords: ['தமிழ்'] });
  await store.upsertBatch(
    [seed, match].map((document) => ({ document, vector }))
  );
  assert.deepEqual(
    (await store.searchKeywords('தமிழ்', {}, 1)).map(
      ({ document }) => document.sourceId
    ),
    ['1']
  );
  assert.deepEqual(
    (await store.searchRelatedKeywords(seed, {})).map(
      ({ document }) => document.sourceId
    ),
    ['2']
  );
});

it('retrieves compound keywords, prioritizes multiple matching terms and honors filters', async () => {
  const { directory, store } = await versionTestStore();
  const vector = quantize([1, 0]);
  try {
    await store.upsertBatch(
      [
        doc('1', { keywords: ['barbershop', 'murder'], voteCount: 150 }),
        doc('2', { keywords: ['murder'], voteCount: 9500 }),
        doc('3', { keywords: ['murder'], voteCount: 20 }),
        doc('4', { keywords: ['barber', 'murder'], originalLanguage: 'ko' }),
        doc('5', { keywords: ['barber', 'murder'], mediaType: 'tv' }),
        doc('6', { keywords: ['barber', 'murder'], year: 1980 }),
        doc('7', { keywords: ['barber', 'murder'], genreIds: [35] }),
        doc('8', { keywords: ['barber', 'murder'], voteAverage: 5 }),
        doc('9', { keywords: ['lucid dreaming', 'a risky heist'] }),
        doc('10', { keywords: ['barber', 'murder'], voteCount: 25 }),
        doc('11', { keywords: ['barber', 'murder'], year: 2030 }),
      ].map((document) => ({ document, vector }))
    );
    const matches = await store.searchKeywords('barber murders', {
      mediaType: 'movie',
      language: 'en',
      yearFrom: 2010,
      yearTo: 2025,
      minRating: 7,
      minVotes: 50,
      genre: 12,
    });
    assert.deepEqual(
      matches.map(({ document }) => document.sourceId),
      ['1', '2']
    );
    assert.ok(matches[0].score > matches[1].score);
    assert.deepEqual(matches[0].methods, ['tmdb-keyword']);
    assert.deepEqual(
      (await store.searchKeywords('murder', { minVotes: 500 }, 1)).map(
        ({ document }) => document.sourceId
      ),
      ['2']
    );
    assert.equal(
      (await store.searchKeywords('film about a dream heist'))[0].document
        .sourceId,
      '9'
    );
    assert.deepEqual(await store.searchKeywords('barb'), []);
    const stopped = AbortSignal.abort(new Error('Search cancelled'));
    await assert.rejects(
      store.searchKeywords('murder', {}, 10, stopped),
      /Search cancelled/
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('enriches high-vote titles without updating vectors, and maintains keyword coverage through refresh and deletion', async () => {
  const { directory, store } = await versionTestStore();
  const vector = quantize([1, 0]);
  const pending = async () =>
    (await store.nextKeywordEnrichment('tmdb', 16)).map(
      ({ sourceId }) => sourceId
    );
  try {
    await store.upsertBatch(
      [
        doc('1', { voteCount: 200 }),
        doc('2', { voteCount: 3000 }),
        doc('3', { voteCount: 99 }),
        doc('4', { voteCount: 4000, keywords: [] }),
        doc('5', { voteCount: 7000, source: 'other' }),
      ].map((document) => ({ document, vector }))
    );
    assert.deepEqual(await pending(), ['2', '1']);
    assert.equal((await store.nextKeywordEnrichment('tmdb', 1)).length, 1);
    const before = await store.documentVersion();
    await store.setKeywords('tmdb', 'movie', '2', ['barber', 'murder']);
    await store.setKeywords('tmdb', 'movie', '1', []);
    assert.equal(await store.documentVersion(), before);
    assert.deepEqual((await store.find('tmdb', 'movie', '2'))?.vector, vector);
    assert.deepEqual(await pending(), []);
    assert.equal(
      (await store.searchKeywords('barber'))[0]?.document.sourceId,
      '2'
    );

    await store.upsert(
      doc('2', { voteCount: 3200, title: 'New card' }),
      vector
    );
    assert.equal(
      (await store.searchKeywords('barber'))[0]?.document.title,
      'New card'
    );
    assert.deepEqual(await pending(), []);
    const explicit = doc('2', { voteCount: 3200, keywords: ['dream'] });
    await store.upsert(explicit, vector);
    assert.deepEqual(await store.searchKeywords('barber'), []);
    assert.equal(
      (await store.searchKeywords('dream'))[0]?.document.sourceId,
      '2'
    );
    await store.setKeywords('tmdb', 'movie', '2', []);
    await store.upsert(explicit, vector);
    assert.equal(
      (await store.searchKeywords('dream'))[0]?.document.sourceId,
      '2'
    );

    await store.remove('tmdb', 'movie', '2');
    assert.deepEqual(await store.searchKeywords('dream'), []);
    await store.upsert(doc('2', { voteCount: 3200 }), vector);
    assert.deepEqual(await pending(), ['2']);
    assert.deepEqual(await store.searchKeywords('dream'), []);
    await store.upsert(doc('2', { voteCount: 3200, keywords: [] }), vector);
    assert.deepEqual(await pending(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('interrupts an aborted lexical read on its own connection', async () => {
  const { directory, store } = await versionTestStore();
  const internal = store as unknown as VersionTestInternals & {
    db: unknown;
  };
  const original = internal.all.bind(store);
  let started: () => void = () => undefined;
  let release: () => void = () => undefined;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reader: { interrupt: () => void } | undefined;
  let interrupts = 0;
  internal.all = async (...args) => {
    if (args[0].includes('smart_fts MATCH ?')) {
      reader = args[2] as typeof reader;
      if (reader && reader !== internal.db) {
        const interrupt = reader.interrupt.bind(reader);
        reader.interrupt = () => {
          interrupts++;
          interrupt();
        };
      }
      started();
      await held;
    }
    return original(...args);
  };
  try {
    await store.upsert(doc('30'), quantize([1, 0]));
    const controller = new AbortController();
    const reason = new Error('New search started');
    const search = store.searchLexical('family', {}, 5, controller.signal);
    await running;
    controller.abort(reason);
    release();
    await assert.rejects(search, (error) => error === reason);
    assert.ok(reader);
    assert.notEqual(reader, internal.db);
    assert.equal(interrupts, 1);
    assert.ok(await store.documentVersion());
  } finally {
    release();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps the catalog count across writes and reopens without a full scan', async () => {
  const { directory, filename, store } = await versionTestStore();
  const reopened = new SmartStore(filename);
  try {
    await store.upsert(doc('1'), quantize([1, 0]));
    await store.upsert(doc('2'), quantize([0, 1]));
    await store.upsert(doc('1', { title: 'Updated title' }), quantize([1, 0]));
    await store.upsert(doc('3'), quantize([1, 1]));
    await store.remove('tmdb', 'movie', '3');
    const internals = reopened as unknown as VersionTestInternals;
    const all = internals.all.bind(reopened);
    const counts: string[] = [];
    internals.all = (sql, params, db) => {
      if (sql.includes('count(*)')) counts.push(sql);
      return all(sql, params, db);
    };

    assert.equal(await reopened.initialize(), 2);
    assert.deepEqual(counts, []);
    assert.deepEqual(reopened.lexicalStatus(), {
      indexed: 2,
      total: 2,
      indexing: false,
      complete: true,
      error: undefined,
    });
  } finally {
    await reopened.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('serves the old plot index through a cancelled upgrade and atomically publishes the replacement', async () => {
  const { directory, filename, store: existing } = await versionTestStore();
  const vector = quantize([1, 0]);
  const original = doc('22', {
    title: 'Moonlit Bakery',
    overview: 'A baker discovers a mystery in the village',
    keywords: ['baking'],
  });
  const reader = new SmartStore(filename);
  let store: SmartStore | undefined;
  let entered: () => void = () => undefined;
  let release: () => void = () => undefined;
  const rebuilding = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const beforeRebuild = new Promise<void>((resolve) => {
    release = resolve;
  });
  const plotDefinition = async () => {
    const [row] = (await (reader as unknown as VersionTestInternals).all(
      "SELECT sql FROM sqlite_schema WHERE name='smart_fts'"
    )) as {
      sql: string;
    }[];
    return row.sql;
  };
  try {
    await existing.upsert(original, vector);
    await existing.upsert(doc('23', { title: 'Glass Lighthouse' }), vector);
    const old = existing as unknown as VersionTestInternals;
    for (const sql of [
      'DROP TRIGGER smart_fts_insert',
      'DROP TRIGGER smart_fts_update',
      'DROP TRIGGER smart_fts_delete',
      'DROP TABLE smart_plot_terms',
      'DROP TABLE smart_fts',
      'DROP VIEW smart_plot_content',
      "CREATE VIRTUAL TABLE smart_fts USING fts5(title, overview, columnsize=1, tokenize='unicode61 remove_diacritics 2')",
      'CREATE VIRTUAL TABLE smart_plot_terms USING fts5vocab(smart_fts, col)',
      "INSERT INTO smart_fts(rowid,title,overview) SELECT id, json_extract(document, '$.title'), json_extract(document, '$.overview') FROM smart_documents WHERE sourceId = '22'",
    ])
      await old.run(sql);
    await existing.close();

    store = new SmartStore(filename);
    const internals = store as unknown as VersionTestInternals;
    const run = internals.run.bind(store);
    internals.run = async (sql, params, db) => {
      if (sql.includes("VALUES ('rebuild')")) {
        entered();
        await beforeRebuild;
      }
      return run(sql, params, db);
    };
    await store.initialize();
    await rebuilding;
    assert.doesNotMatch(await plotDefinition(), /smart_plot_content/);
    assert.equal(store.lexicalStatus().indexed, 1);
    assert.equal(store.lexicalStatus().total, 2);
    assert.equal(
      (await store.searchLexical('Moonlit Bakery'))[0]?.document.sourceId,
      '22'
    );
    assert.equal(
      (await store.searchLexical('village'))[0]?.document.sourceId,
      '22'
    );

    store.pauseLexical();
    release();
    await internals.lexicalTask;
    assert.doesNotMatch(await plotDefinition(), /smart_plot_content/);
    assert.equal(store.lexicalStatus().complete, false);

    store.resumeLexical();
    await internals.lexicalTask;
    assert.match(await plotDefinition(), /smart_plot_content/);
    assert.equal(store.lexicalStatus().complete, true);
    assert.equal(store.lexicalStatus().indexed, 2);
    assert.equal(
      (await store.searchLexical('Glass Lighthouse'))[0]?.document.sourceId,
      '23'
    );
    assert.deepEqual((await store.find('tmdb', 'movie', '22'))?.vector, vector);
    assert.equal(
      (await store.searchLexical('Moonlit Bakery'))[0]?.document.sourceId,
      '22'
    );
    assert.equal(
      (await store.searchLexical('village'))[0]?.document.sourceId,
      '22'
    );

    await reader.upsert(
      {
        ...original,
        title: 'The Observatory',
        overview: 'An inventor watches a comet',
      },
      vector
    );
    assert.equal((await store.searchLexical('Moonlit Bakery')).length, 0);
    assert.equal(
      (await store.searchLexical('The Observatory'))[0]?.document.sourceId,
      '22'
    );
    assert.equal((await store.searchLexical('village')).length, 0);
    assert.equal(
      (await store.searchLexical('comet'))[0]?.document.sourceId,
      '22'
    );
    await reader.remove('tmdb', 'movie', '22');
    assert.equal((await store.searchLexical('comet')).length, 0);
    await run(
      "INSERT INTO smart_fts(smart_fts, rank) VALUES ('integrity-check', 1)"
    );
  } finally {
    release();
    await store?.close();
    await reader.close();
    if (!store) await existing.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('returns the same filtered rankings for separate and batched query vectors', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const vectors = [
      [1, 0],
      [0, 1],
      [1, 1],
    ].map(quantize);
    for (let index = 0; index < 12; index++) {
      await store.upsert(
        doc(String(index), {
          originalLanguage: index % 2 ? 'en' : 'fr',
          voteCount: index * 139,
        }),
        vectors[index % vectors.length]
      );
    }
    const filters = { language: 'en' };
    const independent = await Promise.all(
      vectors.map((vector) => store.search(vector, filters, 3))
    );
    const batch = await store.searchMany(vectors, filters, 3);
    assert.deepEqual(batch, independent);
    await assert.rejects(
      store.searchMany(vectors, filters, 3, AbortSignal.abort()),
      { name: 'AbortError' }
    );
  } finally {
    await store.close();
  }
});

it(
  'uses native SQLite ranking with the same scores, filters and stable ties',
  { skip: !process.env.SEERR_TEST_VECTOR_EXTENSION },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-native-'));
    const filename = path.join(directory, 'store.sqlite3');
    const portable = new SmartStore(filename, '');
    const native = new SmartStore(
      filename,
      process.env.SEERR_TEST_VECTOR_EXTENSION
    );
    const unavailable = new SmartStore(
      filename,
      path.join(directory, 'missing.dylib')
    );
    const nativeMethods = native as unknown as VersionTestInternals;
    const nativeRun = nativeMethods.run.bind(native);
    const measured = new WeakSet<sqlite3.Database>();
    let extensionLoads = 0;
    nativeMethods.run = (sql, params, connection) => {
      if (sql === 'BEGIN') {
        const reader = connection as sqlite3.Database;
        if (!measured.has(reader)) {
          measured.add(reader);
          const load = reader.loadExtension.bind(reader);
          reader.loadExtension = (filename, callback) => {
            extensionLoads++;
            return load(filename, callback);
          };
        }
      }
      return nativeRun(sql, params, connection);
    };
    try {
      await portable.initialize();
      const vectors = [
        [1, 0, -1],
        [0, 1, -1],
        [-1, 0, 1],
        [1, 0, 0],
      ].map(quantize);
      await portable.upsertBatch(
        Array.from({ length: 50 }, (_, index) => ({
          document: doc(String(index), {
            originalLanguage: index % 2 ? 'en' : 'fr',
            voteCount: (index % 7) * 123,
          }),
          vector: vectors[index % vectors.length],
        }))
      );
      await native.initialize();
      const expected = await portable.searchMany(
        vectors,
        { language: 'en' },
        6
      );
      assert.deepEqual(
        await native.searchMany(vectors, { language: 'en' }, 6),
        expected
      );
      assert.equal(native.vectorBackend, 'sqlite');
      assert.deepEqual(
        await native.searchMany(vectors, { language: 'ko' }, 6),
        [[], [], [], []]
      );
      assert.deepEqual(
        await unavailable.searchMany(vectors, { language: 'en' }, 6),
        expected
      );
      assert.equal(unavailable.vectorBackend, 'javascript');

      const tiedVector = quantize([1, 0, 1]);
      await portable.upsertBatch([
        {
          document: doc('50', { originalLanguage: 'fr', voteCount: 1000 }),
          vector: tiedVector,
        },
        {
          document: doc('51', { originalLanguage: 'en', voteCount: 1000 }),
          vector: tiedVector,
        },
      ]);
      // The native covering index reads English first. The French title
      // must still win because its lower row ID breaks an exact rank tie.
      const tied = await portable.search(tiedVector, {}, 1);
      assert.equal(tied[0]?.document.sourceId, '50');
      assert.deepEqual(await native.search(tiedVector, {}, 1), tied);
      const batchVectors = Array.from({ length: 8 }, (_, query) =>
        quantize(
          Array.from({ length: 48 }, (_, i) => Math.sin((i + 1) * (query + 1)))
        )
      );
      await portable.upsertBatch(
        batchVectors.map((vector, index) => ({
          document: doc(String(70 + index), {
            voteCount: index * 300,
            originalLanguage: 'en',
          }),
          vector,
        }))
      );
      assert.deepEqual(
        await native.searchMany(
          batchVectors,
          { language: 'en', minVotes: 200 },
          5
        ),
        await portable.searchMany(
          batchVectors,
          { language: 'en', minVotes: 200 },
          5
        )
      );
      assert.equal(extensionLoads, 1);
    } finally {
      await Promise.all([
        portable.close(),
        native.close(),
        unavailable.close(),
      ]);
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('applies plot filters before limiting the ranked candidate pool', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const seed = doc('seed', {
      overview: 'A conglomerate wrestles with succession.',
    });
    const vector = quantize([1, 0]);
    await store.upsertBatch([
      { document: seed, vector },
      ...Array.from({ length: 350 }, (_, index) => ({
        document: doc(`distractor-${index}`, {
          overview: 'A conglomerate faces a succession crisis.',
          originalLanguage: 'en',
        }),
        vector,
      })),
      {
        document: doc('filtered-match', {
          overview: 'A conglomerate manages its succession.',
          originalLanguage: 'ko',
        }),
        vector,
      },
      {
        document: doc('below-vote-floor', {
          overview: 'A conglomerate manages its succession.',
          originalLanguage: 'ko',
          voteCount: 9,
        }),
        vector,
      },
    ]);
    // Model the vocabulary thresholds of a populated catalog while keeping
    // this regression fixture small enough to run quickly.
    (store as unknown as { lexicalCount: number }).lexicalCount = 20_000;
    const filters = {
      mediaType: 'movie' as const,
      language: 'ko',
      minVotes: 1,
    };
    const matches = await store.searchRelatedPlots(seed, filters);
    const internal = store as unknown as {
      relatedMetadataAvailable: boolean;
    };
    assert.equal(internal.relatedMetadataAvailable, true);
    internal.relatedMetadataAvailable = false;
    assert.deepEqual(await store.searchRelatedPlots(seed, filters), matches);
    assert.deepEqual(
      await store.searchRelatedPlots(seed, { ...filters, minVotes: 101 }),
      []
    );
    assert.deepEqual(
      matches.map(({ document }) => document.sourceId),
      ['filtered-match']
    );
  } finally {
    await store.close();
  }
});

it('loads independently enriched keywords with an indexed recommendation seed', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const seed = doc('seed');
    const vector = quantize([1, 0]);
    await store.upsert(seed, vector);
    assert.equal(
      (await store.find('tmdb', 'movie', 'seed'))?.document.keywords,
      undefined
    );
    await store.setKeywords('tmdb', 'movie', 'seed', [
      'media empire',
      'family business',
    ]);
    assert.deepEqual(
      (await store.find('tmdb', 'movie', 'seed'))?.document.keywords,
      ['media empire', 'family business']
    );
    await store.setKeywords('tmdb', 'movie', 'seed', []);
    assert.deepEqual(
      (await store.find('tmdb', 'movie', 'seed'))?.document.keywords,
      []
    );
  } finally {
    await store.close();
  }
});

it('keeps specific shared themes visible alongside adaptation labels', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const seed = doc('seed', {
      keywords: [
        'based on graphic novel',
        'murder investigation',
        'family secrets',
      ],
    });
    const match = doc('candidate', {
      keywords: [
        'based on graphic novel',
        'murder investigation',
        'family secrets',
      ],
    });
    const vector = quantize([1, 0]);
    await store.upsertBatch([
      { document: seed, vector },
      { document: match, vector },
    ]);
    const results = await store.searchRelatedKeywords(seed, {
      mediaType: 'movie',
    });
    assert.deepEqual(results[0].topics, [
      'murder investigation',
      'family secrets',
      'based on graphic novel',
    ]);
  } finally {
    await store.close();
  }
});

it('finds exact multiword themes beyond partial keyword matches', async () => {
  const store = new SmartStore(':memory:');
  try {
    await store.initialize();
    const seed = doc('seed', { keywords: ['family business'] });
    const vector = quantize([1, 0]);
    await store.upsertBatch([
      { document: seed, vector },
      ...Array.from({ length: 350 }, (_, index) => ({
        document: doc(`partial-${index}`, {
          keywords: ['family', 'business'],
        }),
        vector,
      })),
      {
        document: doc('exact-theme', { keywords: ['family business'] }),
        vector,
      },
    ]);
    const results = await store.searchRelatedKeywords(seed, {
      mediaType: 'movie',
    });
    assert.deepEqual(
      results.map(({ document }) => document.sourceId),
      ['exact-theme']
    );
    assert.deepEqual(results[0].topics, ['family business']);
  } finally {
    await store.close();
  }
});

it('looks up both seed types in input order, preserving misses and enriched tags', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await store.upsertBatch([
    { document: doc('1'), vector: quantize([1, 0]) },
    { document: doc('1', { mediaType: 'tv' }), vector: quantize([0, 1]) },
    { document: doc('2', { source: 'other' }), vector: quantize([1, 0]) },
  ]);
  await store.setKeywords('tmdb', 'tv', '1', ['creative work']);
  const result = await store.findSeeds('tmdb', [
    { type: 'tv', id: '1' },
    { type: 'movie', id: '2' },
    { type: 'movie', id: '1' },
    { type: 'tv', id: '1' },
  ]);
  assert.deepEqual(
    result.map((entry) => entry?.document.mediaType),
    ['tv', undefined, 'movie', 'tv']
  );
  assert.deepEqual(result[0]?.document.keywords, ['creative work']);
  assert.deepEqual(result[0], result[3]);
});
