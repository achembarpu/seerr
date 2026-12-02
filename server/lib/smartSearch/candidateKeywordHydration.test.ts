import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { MetadataSource, SmartDocument } from './types';
import { quantize } from './vectors';

it('uses sidecar-only candidate themes in similar and personalized rankings', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const vector = quantize([1, 0]);
  const doc = (sourceId: string, title: string): SmartDocument => ({
    source: 'tmdb',
    sourceId,
    mediaType: 'tv',
    title,
    overview: 'A mystery about a hero.',
    originalLanguage: 'en',
    year: 2020,
    genreIds: [18, 9648],
    voteAverage: 7.5,
    voteCount: 100,
    popularity: 10,
    card: { posterPath: '/poster.jpg' },
  });
  const seed = { ...doc('1', 'Seed'), keywords: ['stage magician'] };
  const peer = doc('2', 'Peer');
  const other = doc('3', 'Other');
  await store.upsertBatch(
    [seed, peer, other].map((document) => ({ document, vector }))
  );
  await store.setKeywords('tmdb', 'tv', '2', ['stage magician']);
  t.mock.method(store, 'searchNeighbors', async () => [
    [
      { document: other, score: 0.62 },
      { document: peer, score: 0.6 },
    ],
  ]);
  t.mock.method(store, 'searchRelatedPlots', async () => []);
  t.mock.method(store, 'searchRelatedKeywords', async () => []);
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => undefined,
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => {
      throw new Error('An indexed-only query must stay local');
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(() => service.close());
  const similar = await service.similar('tv', '1', {}, 'en', {
    indexedOnly: true,
  });
  assert.equal(similar[0]?.document.sourceId, '2');
  assert.deepEqual(
    similar.find(({ document }) => document.sourceId === '2')?.document
      .keywords,
    ['stage magician']
  );
  const internals = service as unknown as {
    candidateVectors: (...args: unknown[]) => Promise<unknown>;
    hydrateRecommendationPools: (...args: unknown[]) => Promise<unknown>;
  };
  const candidateVectors = internals.candidateVectors.bind(service);
  const hydrate = internals.hydrateRecommendationPools.bind(service);
  let release = () => {};
  const hydrationStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  t.mock.method(internals, 'candidateVectors', async (...args: unknown[]) => {
    await hydrationStarted;
    return candidateVectors(...args);
  });
  t.mock.method(
    internals,
    'hydrateRecommendationPools',
    async (...args: unknown[]) => {
      release();
      return hydrate(...args);
    }
  );
  const personalized = await Promise.race([
    service.recommendations(
      [{ type: 'tv', id: '1', basis: 'history' }],
      {},
      'en',
      { localOnly: true }
    ),
    delay(1800).then(() => {
      throw new Error('Recommendation work ran sequentially');
    }),
  ]);
  assert.equal(personalized[0]?.document.sourceId, '2');
  assert.equal(other.keywords, undefined);
});

it('bounds stalled hydration, isolates late results, and retries after the short cache period', async (t) => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const store = new SmartStore(':memory:');
  await store.initialize();
  const vector = quantize([1, 0]);
  const base: SmartDocument = {
    source: 'tmdb',
    sourceId: '1',
    mediaType: 'tv',
    title: 'Seed',
    overview: 'A mystery about a hero.',
    originalLanguage: 'en',
    year: 2020,
    genreIds: [18, 9648],
    voteAverage: 7.5,
    voteCount: 100,
    popularity: 10,
    card: { posterPath: '/poster.jpg' },
  };
  const seed = { ...base, keywords: ['stage magician'] };
  const peer = { ...base, sourceId: '2', title: 'Peer' };
  const other = { ...base, sourceId: '3', title: 'Other' };
  await store.upsertBatch(
    [seed, peer, other].map((document) => ({ document, vector }))
  );
  await store.setKeywords('tmdb', 'tv', '2', ['stage magician']);
  t.mock.method(store, 'searchNeighbors', async () => [
    [
      { document: other, score: 0.62 },
      { document: peer, score: 0.6 },
    ],
  ]);
  t.mock.method(store, 'searchRelatedPlots', async () => []);
  t.mock.method(store, 'searchRelatedKeywords', async () => []);
  const original = store.hydrateKeywords.bind(store);
  let attempts = 0;
  let release = () => {};
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  t.mock.method(
    store,
    'hydrateKeywords',
    async (documents: SmartDocument[], signal?: AbortSignal) => {
      if (++attempts === 1) {
        await stalled;
        const candidate = documents.find(
          (document) => document.sourceId === '2'
        );
        if (candidate) candidate.keywords = ['stage magician'];
        return;
      }
      return original(documents, signal);
    }
  );
  const service = new SmartSearchService(
    () => true,
    undefined,
    {
      id: 'tmdb',
      fetchOne: async () => undefined,
      fetchPage: async () => ({ documents: [], totalPages: 0 }),
    },
    () => store
  );
  t.after(() => service.close());
  const options = { indexedOnly: true };
  const timeout = delay(1800).then(() => {
    throw new Error('A stalled hydration blocked the recommendation');
  });
  const first = await Promise.race([
    service.similar('tv', '1', {}, 'en', options),
    timeout,
  ]);
  assert.equal(first[0].document.sourceId, '3');
  assert.equal(
    (await service.similar('tv', '1', {}, 'en', options))[0].document.sourceId,
    '3'
  );
  assert.equal(attempts, 1);
  release();
  await delay(5);
  assert.equal(first[0].document.keywords, undefined);
  assert.equal((peer as SmartDocument).keywords, undefined);
  now += 30_001;
  await delay(5);
  assert.equal(
    (await service.similar('tv', '1', {}, 'en', options))[0].document.sourceId,
    '2'
  );
  assert.equal(attempts, 2);
});
