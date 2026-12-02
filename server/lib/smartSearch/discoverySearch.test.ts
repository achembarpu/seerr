import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EmbeddingEngine } from './engine';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

it('grounds discovery in indexed titles, preserves filters and falls back on model failure', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const documents: SmartDocument[] = [
    {
      sourceId: '1',
      title: 'Shady Grove',
      overview: 'A dark animated thriller.',
      year: 2005,
    },
    {
      sourceId: '2',
      title: 'Under a Paper Moon',
      overview: 'Two friends make lanterns.',
      year: 2011,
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
      phrases: ['a warm story about kindness'],
      titles: [
        { title: 'Under a Paper Moon', year: 2011 },
        { title: 'Beyond the Hills', year: 2000 },
        { title: 'A Quiet Village', year: 1975 },
        { title: 'A Made-Up Title', year: 2001 },
      ],
    })
  );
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
      return candidates.map((title) =>
        title.includes('Under a Paper Moon') ? 3 : 1
      );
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
      async embed() {
        return [[1, 0]];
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
    assert.equal(
      (
        await store.findExactTitle('A Quiet Village', {
          yearFrom: 1975,
          yearTo: 1975,
        })
      )?.title,
      undefined
    );
    assert.equal(
      (
        await store.findExactTitle('Under a Paper Moon', {
          yearFrom: 2011,
          yearTo: 2011,
        })
      )?.title,
      'Under a Paper Moon'
    );
    const query = 'cozy animated movie';
    const filters = { mediaType: 'movie' as const, genre: 16 };
    const results = await service.search(query, filters);
    assert.equal(results[0]?.document.title, 'Under a Paper Moon');
    assert.equal(results[0]?.reranked, true);
    assert.equal(plan.mock.callCount(), 1);
    await service.search('Scary Movie', {});
    await service.search('movies without violence', {});
    assert.equal(plan.mock.callCount(), 1);
    unavailable = true;
    const recovered = await service.search(query, filters);
    assert.equal(score.mock.callCount(), 2);
    assert.equal(recovered[0]?.document.title, 'Shady Grove');
    assert.equal(recovered[0]?.reranked, undefined);
  } finally {
    Object.assign(settings, previous);
    await service.close();
  }
});
