import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EmbeddingEngine } from './engine';
import { SmartSearchService } from './service';
import { shortFilmsForSearch } from './shortFilms';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

it('retrieves catalog concepts, preserves filters and falls back on model failure', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const documents: SmartDocument[] = [
    {
      sourceId: '1',
      title: 'Shady Grove',
      overview: 'A dark animated thriller.',
      year: 2005,
      runtime: 20,
    },
    {
      sourceId: '2',
      title: 'Under a Paper Moon',
      overview: 'Two friends make lanterns.',
      year: 2011,
      runtime: 75,
    },
    {
      sourceId: '3',
      title: 'Scary Movie',
      overview: 'A parody of slasher films.',
      year: 2000,
    },
    {
      sourceId: '4',
      title: 'A Quiet Village',
      overview: 'Neighbors help an elderly friend.',
      year: 2010,
    },
    {
      sourceId: '5',
      title: 'Beyond the Hills',
      overview: 'Peaceful life in the country.',
      year: 2000,
      mediaType: 'tv' as const,
    },
  ].map((item) => ({
    source: 'tmdb',
    mediaType: 'movie',
    originalLanguage: 'en',
    genreIds: [16],
    voteAverage: 7,
    voteCount: 20,
    popularity: 0,
    card: { id: Number(item.sourceId) },
    ...item,
  }));
  for (const [index, document] of documents.entries())
    await store.upsert(document, quantize(index === 0 ? [1, 0] : [0, 1]));
  await store.upsert({ ...documents[0], runtime: undefined }, quantize([1, 0]));
  assert.equal((await store.find('tmdb', 'movie', '1'))?.document.runtime, 20);
  await store.setKeywords('tmdb', 'movie', '3', ['light', 'hearted']);
  await store.setKeywords('tmdb', 'movie', '4', ['light-hearted']);
  await store.setKeywords('tmdb', 'tv', '5', ['light-hearted']);
  const settings = getSettings().main;
  const previous = {
    smartSearchDiscovery: settings.smartSearchDiscovery,
    smartSearchRerank: settings.smartSearchRerank,
    smartSearchLiveKeywords: settings.smartSearchLiveKeywords,
  };
  settings.smartSearchDiscovery = true;
  settings.smartSearchRerank = false;
  settings.smartSearchLiveKeywords = false;
  t.mock.method(
    EmbeddingEngine.prototype,
    'start',
    async function (this: EmbeddingEngine) {
      this.phase = 'ready';
    }
  );
  const plan = t.mock.method(
    EmbeddingEngine.prototype,
    'expandDiscovery',
    async () => ({
      phrases: ['cozy animated movie', 'a warm story about kindness'],
      tags: ['lighthearted'],
      titles: [
        { title: 'Under a Paper Moon', year: 2011 },
        { title: 'Beyond the Hills', year: 2000 },
        { title: 'A Quiet Village', year: 1975 },
        { title: 'A Made-Up Title', year: 2001 },
      ],
    })
  );
  const exact = t.mock.method(store, 'findExactTitle');
  let unavailable = false;
  const score = t.mock.method(
    EmbeddingEngine.prototype,
    'scoreDiscovery',
    async (_query: string, candidates: string[]) => {
      if (unavailable) throw new Error('test model failure');
      assert.ok(
        candidates.some((title) => title.includes('Under a Paper Moon'))
      );
      assert.ok(
        !candidates.some((title) => title.includes('Beyond the Hills'))
      );
      assert.ok(
        candidates.some((text) => text.includes('Catalog tags: light-hearted'))
      );
      return candidates.map((text) => {
        if (text.startsWith('Title: Shady Grove.')) return 3;
        if (text.startsWith('Title: Under a Paper Moon.')) return 2.9;
        return 1;
      });
    }
  );
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed(texts) {
        return texts.map((text) =>
          text === 'a warm story about kindness' ? [0, 1] : [1, 0]
        );
      },
    },
    {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
    },
    () => store
  );
  try {
    const query = 'cozy animated movie';
    const filters = { mediaType: 'movie' as const, genre: 16 };
    const results = await service.search(query, filters);
    assert.equal(results[0]?.document.title, 'Under a Paper Moon');
    assert.equal(results[0]?.reranked, true);
    assert.ok(
      results
        .find(({ document }) => document.title === 'A Quiet Village')
        ?.methods?.includes('tmdb-keyword')
    );
    assert.ok(results.some(({ document }) => document.title === 'Shady Grove'));
    assert.deepEqual(
      exact.mock.calls.map(({ arguments: args }) => args[0]),
      [query]
    );
    assert.deepEqual(
      (await store.searchCatalogTags(['lighthearted'], filters)).map(
        ({ document }) => document.title
      ),
      ['A Quiet Village']
    );
    assert.deepEqual(
      await store.searchCatalogTags(['lighthearted'], {
        ...filters,
        yearFrom: 2020,
      }),
      []
    );
    assert.equal(plan.mock.callCount(), 1);
    await service.search('Scary Movie', {});
    await service.search('movies without violence', {});
    assert.equal(plan.mock.callCount(), 1);
    unavailable = true;
    const recovered = await service.search(query, filters);
    assert.equal(score.mock.callCount(), 2);
    assert.ok(
      recovered.some(({ document }) => document.title === 'Shady Grove')
    );
    assert.equal(recovered[0]?.reranked, undefined);
  } finally {
    Object.assign(settings, previous);
    await service.close();
  }
});

it('demotes known shorts for descriptive searches and honors an explicit short or title', async () => {
  const base: SmartDocument = {
    source: 'tmdb',
    sourceId: '1',
    mediaType: 'movie',
    title: 'The Cozy Film',
    overview: 'Friends make lanterns.',
    originalLanguage: 'en',
    year: 2005,
    genreIds: [16],
    voteAverage: 0,
    voteCount: 0,
    popularity: 0,
    card: {},
  };
  const short = { ...base, runtime: 40 };
  const synopsis = { ...base, overview: 'An animated short about lanterns.' };
  const tagged = { ...base, keywords: ['short film'] };
  const feature = { ...tagged, runtime: 75 };
  const series = { ...tagged, mediaType: 'tv' as const };
  const films = [short, synopsis, tagged, base, feature, series];
  assert.deepEqual(
    await shortFilmsForSearch('cozy animated movie', films),
    new Set([short, synopsis, tagged])
  );
  assert.deepEqual(
    await shortFilmsForSearch('cozy animated short films', films),
    new Set()
  );
  assert.deepEqual(await shortFilmsForSearch(base.title, films), new Set());
});
