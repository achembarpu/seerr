import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CatalogTagIndex } from './catalogTagIndex';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const film = (
  sourceId: string,
  overrides: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId,
  mediaType: 'movie',
  title: `Film ${sourceId}`,
  overview: 'A young person goes on an adventure.',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [16],
  voteCount: 150,
  voteAverage: 7.5,
  popularity: 2,
  card: { id: Number(sourceId) },
  ...overrides,
});

it('uses actual sidecar tags for both a query and a seed, independently of plot', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['whimsical'] });
  const target = film('2', { keywords: ['outdated'] });
  const distant = film('3', { keywords: ['gory'] });
  const series = film('4', { mediaType: 'tv', keywords: ['gentle'] });
  const synopsis = quantize([0, 0, 1]);
  await store.upsertBatch(
    [seed, target, distant, series].map((document) => ({
      document,
      vector: synopsis,
    }))
  );
  const before = store.catalogTagRevision;
  await store.setKeywords('tmdb', 'movie', '2', ['gentle']);
  const updated = store.catalogTagRevision;
  assert.notEqual(updated, before);
  await store.setKeywords('tmdb', 'movie', '2', ['gentle']);
  assert.equal(store.catalogTagRevision, updated);
  const embeddings = new Map([
    ['whimsical', [1, 0.1, 0]],
    ['gentle', [1, 0, 0]],
    ['gory', [0, 1, 0]],
  ]);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  let requests = 0;
  const embed = async (labels: string[]) => {
    requests++;
    return labels.map((label) => {
      const vector = embeddings.get(label);
      assert.ok(vector, `Unexpected label ${label}`);
      return vector;
    });
  };
  assert.equal(index.ready, false);
  const initial = index.refresh(store, embed, signal);
  assert.equal(index.refresh(store, embed, signal), initial);
  assert.equal(await initial, true);
  assert.equal(index.ready, true);
  assert.equal(requests, 1);
  assert.equal(await index.refresh(store, embed, signal), false);

  const query = quantize([1, 0, 0]);
  const matches = await index.search(
    store,
    { vector: query },
    {
      mediaType: 'movie',
      language: 'en',
      genre: 16,
      yearFrom: 2019,
      minRating: 7,
      minVotes: 100,
    }
  );
  assert.equal(matches[0].document.sourceId, '2');
  assert.equal(matches[0].relevanceScore, 1);
  assert.deepEqual(matches[0].document.keywords, ['gentle']);
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['2', '1']
  );
  const related = await index.search(store, { seed }, { mediaType: 'movie' });
  assert.equal(related[0].document.sourceId, '2');
  assert.ok(related.every(({ document }) => document.sourceId !== '1'));

  const warm = new CatalogTagIndex();
  assert.equal(await warm.refresh(store, embed, signal), true);
  assert.equal(requests, 1);

  await store.upsert({ ...target, voteAverage: 5 }, synopsis);
  const filtered = await index.search(
    store,
    { vector: query },
    { minRating: 7 }
  );
  assert.ok(filtered.every(({ document }) => document.sourceId !== '2'));
});

it('keeps new labels from a canceled build invisible until refresh resumes', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await store.upsert(film('1', { keywords: ['curling'] }), quantize([1, 0]));
  const index = new CatalogTagIndex();
  const canceled = new AbortController();
  const pending = index.refresh(
    store,
    async () => {
      canceled.abort();
      return [[1, 0]];
    },
    canceled.signal
  );
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(index.ready, false);
  const signal = new AbortController().signal;
  assert.deepEqual(await store.catalogTagEmbeddings(signal), new Map());
  assert.equal(await index.refresh(store, async () => [[1, 0]], signal), true);
  assert.equal(index.ready, true);
});

it('preserves one strong catalog tag through unrelated tags in search and similar titles', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['meditative'] });
  const tagged = film('2', {
    keywords: ['quiet', 'mountains', 'cooking', 'competition'],
  });
  const unrelated = film('3', { keywords: ['mountains'] });
  await store.upsertBatch(
    [seed, tagged, unrelated].map((document) => ({
      document,
      vector: quantize([0, 0, 1]),
    }))
  );
  const vectors = new Map([
    ['meditative', [1, 0, 0]],
    ['quiet', [1, 0, 0]],
    ['mountains', [0, 1, 0]],
    ['cooking', [0, 1, 0]],
    ['competition', [0, 1, 0]],
  ]);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) => tags.map((tag) => vectors.get(tag)!),
    signal
  );
  const query = quantize([1, 0, 0]);
  const score = index.scoring(query);
  assert.equal(score?.(tagged), 1);
  assert.equal(score?.(unrelated), 0);
  const search = await index.search(store, { vector: query }, {}, 5, signal);
  assert.deepEqual(
    search.map(({ document }) => document.sourceId),
    ['1', '2']
  );
  const similar = await index.search(store, { seed }, {}, 5, signal);
  assert.equal(similar[0]?.document.sourceId, '2');
});

it('discounts labels that repeat the requested genre and keeps distinct themes', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const genreLabel = 'animated cartoon';
  const topicalLabel = 'restful';
  const documents = [
    ...Array.from({ length: 28 }, (_, i) =>
      film(String(i + 1), { keywords: [genreLabel] })
    ),
    film('29', { keywords: [topicalLabel] }),
    film('30', { keywords: [topicalLabel], genreIds: [18] }),
  ];
  await store.upsertBatch(
    documents.map((document) => ({ document, vector: quantize([0, 0, 1]) }))
  );
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) =>
      tags.map((tag) => (tag === genreLabel ? [1, 0, 0] : [1, 0.3, 0])),
    signal
  );
  const vector = quantize([1, 0, 0]);
  const unadjusted = index.scoring(vector)!;
  const genreAdjusted = index.scoring(vector, 16)!;
  assert.ok(unadjusted(documents[0]) > unadjusted(documents[28]));
  assert.ok(genreAdjusted(documents[0]) < genreAdjusted(documents[28]));
  const matches = await index.search(
    store,
    { vector, genreHint: 16 },
    { genre: 16 }
  );
  assert.equal(matches[0].document.sourceId, '29');
});

it('builds a seed vector from indexed sidecar tags even if the caller has older keywords', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['violent'] });
  const close = film('2', { keywords: ['quiet'] });
  const different = film('3', { keywords: ['violent'] });
  await store.upsertBatch(
    [seed, close, different].map((document) => ({
      document,
      vector: quantize([0, 0, 1]),
    }))
  );
  await store.setKeywords('tmdb', 'movie', '1', ['quiet']);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) =>
      tags.map((tag) => (tag === 'quiet' ? [1, 0, 0] : [0, 1, 0])),
    signal
  );
  const matches = await index.search(store, { seed }, { genre: 16 });
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['2']
  );
});
