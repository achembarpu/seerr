import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  readCatalogRecommendations,
  readCatalogRecommendationsForTitles,
  readSeriesAffinity,
  readSeriesRecommendations,
  refreshCatalogRecommendations,
} from './catalogRecommendations';
import { SmartStore } from './store';
import type { MetadataSource, SmartDocument } from './types';
import { quantize } from './vectors';

const document = (
  sourceId: string,
  overrides: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId,
  mediaType: 'movie',
  title: `Title ${sourceId}`,
  overview: 'A family adventure',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [12],
  voteAverage: 8,
  voteCount: 20,
  popularity: 1,
  card: { id: Number(sourceId) },
  ...overrides,
});

const source = (
  fetchRecommendations: NonNullable<MetadataSource['fetchRecommendations']>
): MetadataSource => ({
  id: 'tmdb',
  fetchRecommendations,
  fetchOne: async () => undefined,
  fetchPage: async () => ({ documents: [], totalPages: 0 }),
});

const add = (store: SmartStore, documents: SmartDocument[]) =>
  store.upsertBatch(
    documents.map((document) => ({ document, vector: quantize([1, 0]) }))
  );

test('loads linked documents for several seeds once without changing their rankings', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(
    store,
    ['1', '2', '3', '4'].map((id) => document(id))
  );
  const refreshedAt = Date.now();
  await store.setStates({
    'catalogRecommendations:tmdb:movie:1': JSON.stringify({
      refreshedAt,
      ids: ['3', '4', 'missing'],
    }),
    'catalogRecommendations:tmdb:movie:2': JSON.stringify({
      refreshedAt,
      ids: ['4', '3'],
    }),
  });
  const ids = ['1', '2', 'missing'];
  const expected = await Promise.all(
    ids.map((id) => readCatalogRecommendations(store, 'tmdb', 'movie', id))
  );
  const original = store.findDocuments.bind(store);
  const find = t.mock.method(store, 'findDocuments', original);
  const actual = await readCatalogRecommendationsForTitles(
    store,
    'tmdb',
    'movie',
    ids
  );
  assert.deepEqual(actual, expected);
  assert.equal(find.mock.callCount(), 1);
  assert.equal(
    new Set(find.mock.calls[0].arguments[2]).size,
    find.mock.calls[0].arguments[2].length
  );
});

test('finds series corroborated by public lists in either direction', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(
    store,
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].map((id) =>
      document(id, { mediaType: 'tv' })
    )
  );
  const refreshedAt = Date.now();
  const list = (ids: string[]) => JSON.stringify({ refreshedAt, ids });
  await store.setStates({
    'catalogRecommendations:tmdb:tv:1': list(['4', '5', '6']),
    'catalogRecommendations:tmdb:tv:2': list(['4', '5']),
    'catalogRecommendations:tmdb:tv:3': list(['4']),
    'catalogRecommendations:tmdb:tv:7': list(['1', '8', '9']),
    'catalogRecommendations:tmdb:tv:10': list(['1', '8']),
  });
  const matches = await readSeriesAffinity(store, 'tmdb', '1');
  assert.deepEqual(
    new Set(matches.map(({ document }) => document.sourceId)),
    new Set(['2', '8'])
  );
  assert.ok(matches[0].score >= matches[1].score);
  const catalog = await readCatalogRecommendations(store, 'tmdb', 'tv', '1');
  const find = t.mock.method(store, 'findDocuments');
  const combined = await readSeriesRecommendations(store, 'tmdb', '1');
  assert.deepEqual(combined, { catalog, affinity: matches });
  assert.equal(find.mock.callCount(), 1);
  const ids = find.mock.calls[0].arguments[2];
  assert.equal(new Set(ids).size, ids.length);
});

test('refreshes only public catalog seeds and resolves cached links in provider order', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(store, [
    document('1', { voteCount: 1000 }),
    document('1', { mediaType: 'tv', voteCount: 1200 }),
    document('2'),
    document('3'),
    document('4', { source: 'another-catalog', voteCount: 5000 }),
    document('5', { mediaType: 'tv' }),
  ]);
  const fetched: string[] = [];
  const signal = new AbortController().signal;
  const metadata = source(async (type, id, passedSignal) => {
    assert.equal(passedSignal, signal);
    fetched.push(`${type}:${id}`);
    return type === 'movie' ? ['3', '2', '2', '1', '5', '4', '6'] : [];
  });

  assert.deepEqual(
    await readCatalogRecommendations(store, 'tmdb', 'movie', '9'),
    []
  );
  assert.deepEqual(fetched, []);

  await refreshCatalogRecommendations(store, metadata, signal);
  assert.deepEqual(fetched, ['movie:1', 'tv:1']);
  assert.deepEqual(
    (await readCatalogRecommendations(store, 'tmdb', 'movie', '1')).map(
      ({ document: { sourceId } }) => sourceId
    ),
    ['3', '2']
  );
  await refreshCatalogRecommendations(store, metadata, signal);
  assert.deepEqual(fetched, ['movie:1', 'tv:1']);
});

test('serves stale links during refresh outages and drops links past their maximum age', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(store, [document('1', { voteCount: 1000 }), document('2')]);

  const origin = Date.now();
  const day = 24 * 60 * 60 * 1000;
  let now = origin;
  t.mock.method(Date, 'now', () => now);
  const signal = new AbortController().signal;
  const metadata = source(async () => ['2']);
  const read = () => readCatalogRecommendations(store, 'tmdb', 'movie', '1');
  await refreshCatalogRecommendations(store, metadata, signal);
  assert.equal((await read()).length, 1);

  now = origin + 29 * day;
  const unavailable = source(async () => {
    throw new Error('Unavailable');
  });
  await assert.rejects(
    refreshCatalogRecommendations(store, unavailable, signal),
    /Unavailable/
  );
  assert.equal((await read()).length, 1);

  now = origin + 85 * day;
  assert.deepEqual(await read(), []);
  await refreshCatalogRecommendations(store, metadata, signal);
  assert.equal((await read()).length, 1);
});

test('does not persist a provider response that finishes after cancellation', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(store, [document('1', { voteCount: 1000 }), document('2')]);

  const controller = new AbortController();
  const metadata = source(async () => {
    controller.abort();
    return ['2'];
  });
  await assert.rejects(
    refreshCatalogRecommendations(store, metadata, controller.signal),
    { name: 'AbortError' }
  );
  assert.deepEqual(
    await readCatalogRecommendations(store, 'tmdb', 'movie', '1'),
    []
  );
});

test('chooses due work within the catalog cohort even when a lower-ranked title is unpopulated', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(
    store,
    Array.from({ length: 1001 }, (_, index) =>
      document(String(index + 1), { voteCount: 2000 - index })
    )
  );
  const prefix = 'catalogRecommendations:tmdb:movie:';
  const now = Date.now();
  await store.setState(
    `${prefix}1`,
    JSON.stringify({ refreshedAt: now, ids: [] })
  );
  const due = await store.catalogRecommendationSeeds(
    'tmdb',
    'movie',
    prefix,
    now - 1,
    1001
  );
  assert.equal(due.length, 999);
  assert.equal(due[0], '2');
  assert.equal(due.at(-1), '1000');
  assert.ok(!due.includes('1001'));
});

test('recovers reverse links and independent paths without admitting single-hop noise', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(
    store,
    Array.from({ length: 9 }, (_, index) => document(String(index + 1)))
  );
  const refreshedAt = Date.now();
  const outgoing = {
    '1': ['2', '3'],
    '2': ['1', '4', '5'],
    '3': ['4'],
    '6': ['1'],
    '7': ['1'],
  };
  await store.setStates(
    Object.fromEntries(
      Object.entries(outgoing).map(([id, ids]) => [
        `catalogRecommendations:tmdb:movie:${id}`,
        JSON.stringify({ refreshedAt, ids }),
      ])
    )
  );
  await store.setStates({
    'catalogRecommendations:tmdb:movie:7': JSON.stringify({
      refreshedAt: refreshedAt - 90 * 86400000,
      ids: ['1'],
    }),
    'catalogRecommendations:tmdb:tv:8': JSON.stringify({
      refreshedAt,
      ids: ['1'],
    }),
    'catalogRecommendations:other:movie:9': JSON.stringify({
      refreshedAt,
      ids: ['1'],
    }),
  });

  const links = await readCatalogRecommendations(store, 'tmdb', 'movie', '1');
  const entries = new Map(
    links.map((entry) => [entry.document.sourceId, entry])
  );
  assert.deepEqual([...entries.keys()].sort(), ['2', '3', '4', '6']);
  assert.ok(entries.get('2')!.strength > entries.get('3')!.strength);
  assert.equal(entries.get('4')!.direct, false);
  assert.equal(entries.get('6')!.direct, false);
  assert.equal(entries.get('6')!.reverse, true);
  assert.equal(entries.get('4')!.reverse, false);
});

test('keeps underrepresented catalog languages eligible even when they miss the global cutoff', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(store, [
    ...Array.from({ length: 1000 }, (_, index) =>
      document(String(index + 1), { voteCount: 3000 - index })
    ),
    document('2001', { originalLanguage: 'eu', voteCount: 150 }),
    document('2002', { originalLanguage: 'eu', voteCount: 30 }),
  ]);
  const due = await store.catalogRecommendationSeeds(
    'tmdb',
    'movie',
    'catalogRecommendations:tmdb:movie:',
    Date.now(),
    2000
  );
  assert.equal(due.length, 1001);
  assert.equal(due.at(-1), '2001');
});

test('fills the local recommendation pool when higher-ranked links are absent', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await add(store, [
    document('seed'),
    ...Array.from({ length: 5 }, (_, index) => document(`available-${index}`)),
  ]);
  const refreshedAt = Date.now();
  const ids = [
    ...Array.from({ length: 40 }, (_, index) => `missing-${index}`),
    ...Array.from({ length: 5 }, (_, index) => `available-${index}`),
  ];
  await store.setStates(
    Object.fromEntries(
      ids.map((id) => [
        `catalogRecommendations:tmdb:movie:${id}`,
        JSON.stringify({ refreshedAt, ids: ['seed'] }),
      ])
    )
  );
  const result = await readCatalogRecommendations(
    store,
    'tmdb',
    'movie',
    'seed'
  );
  assert.deepEqual(
    result.map(({ document }) => document.sourceId),
    ids.slice(40)
  );
});
