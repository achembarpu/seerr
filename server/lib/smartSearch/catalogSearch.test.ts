import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { CatalogDecisions } from './catalogDecisions';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const movie = (
  id: number,
  fields: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId: String(id),
  title: `Film ${id}`,
  mediaType: 'movie',
  originalLanguage: 'en',
  year: 2020,
  overview: 'A young traveler discovers a hidden village.',
  genreIds: [16],
  voteCount: 30,
  voteAverage: 7,
  popularity: 0,
  card: { id },
  ...fields,
});

it('uses real keyword sidecars and respects an explicit genre filter', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      { document: movie(1), vector: quantize([1, 0]) },
      { document: movie(2), vector: quantize([1, 0]) },
      { document: movie(3, { genreIds: [28] }), vector: quantize([1, 0]) },
    ]);
    await store.setKeywords('tmdb', 'movie', '2', ['night market']);
    await store.setKeywords('tmdb', 'movie', '3', ['night market']);
    const { matches: results } = await service.search('night market', {
      genre: 16,
    });
    assert.equal(results[0].document.sourceId, '2');
    assert.ok(results[0].methods?.includes('tmdb-keyword'));
    assert.equal(
      results.some(({ document }) => document.sourceId === '3'),
      false
    );
  });
});

it('honors user format choices when preparing and ranking natural-language queries', async () => {
  let calls = 0;
  const topics: string[] = [];
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        {
          document: movie(1, {
            mediaType: 'tv',
            overview: 'Strangers arrive in winter.',
          }),
          vector: quantize([0.75, 0.25]),
        },
        {
          document: movie(2, {
            voteCount: 1500,
            card: { id: 2, originalTitle: '遠い島' },
          }),
          vector: quantize([1, 0]),
        },
        {
          document: movie(3, { mediaType: 'tv' }),
          vector: quantize([0.75, 0.25]),
        },
      ]);
      const query = 'Une série un peu onirique dans une librairie';
      const topic = 'un peu onirique dans une librairie';
      const result = await service.search(query, {});
      assert.equal(result.inferredFilters?.mediaType, 'tv');
      assert.equal(topics.at(-1), topic);
      assert.ok(
        result.matches.every(({ document }) => document.mediaType === 'tv')
      );

      const explicit = await service.search(query, { mediaType: 'movie' });
      assert.equal(explicit.inferredFilters?.mediaType, undefined);
      assert.equal(topics.at(-1), query);
      assert.ok(
        explicit.matches.every(({ document }) => document.mediaType === 'movie')
      );

      const matching = await service.search(query, { mediaType: 'tv' });
      assert.equal(matching.inferredFilters?.mediaType, undefined);
      assert.equal(topics.at(-1), topic);

      const allFormats = await service.search(query, {}, undefined, undefined, {
        ignoreInferred: ['mediaType'],
      });
      assert.equal(allFormats.inferredFilters?.mediaType, undefined);
      assert.equal(topics.at(-1), query);
      assert.ok(
        allFormats.matches.some(
          ({ document }) => document.mediaType === 'movie'
        )
      );

      calls = 0;
      for (const topic of ['Film 2', '遠い島']) {
        const { matches } = await service.search(topic, {});
        assert.ok(matches.some(({ document }) => document.sourceId === '2'));
      }
      assert.equal(calls, 2);
    },
    {
      async describe(topic) {
        calls++;
        if (topic === 'Film 2' || topic === '遠い島') return { topic };
        return { topic: 'un peu onirique dans une librairie', format: 'tv' };
      },
      async rerank(topic, matches) {
        topics.push(topic);
        return matches;
      },
    }
  );
});

it('applies an inferred genre as a filter and honors explicit overrides', async () => {
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1, { genreIds: [28] }), vector: quantize([1, 0]) },
        { document: movie(2), vector: quantize([1, 0]) },
      ]);
      const query = 'an animated story about a village';
      const ranked = await service.search(query, {});
      assert.deepEqual(
        ranked.matches.map(({ document }) => document.sourceId),
        ['2']
      );
      assert.deepEqual(ranked.inferredFilters, {
        mediaType: undefined,
        genre: 16,
        originalLanguage: undefined,
        yearFrom: undefined,
        yearTo: undefined,
      });

      const filtered = await service.search(query, { genre: 28 });
      assert.deepEqual(
        filtered.matches.map(({ document }) => document.sourceId),
        ['1']
      );
    },
    {
      async describe(topic) {
        return { topic, genreHint: 16 };
      },
    }
  );
});

it('filters inferred and explicit shorts and honors an explicit movie type', async () => {
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1, { runtime: 95 }), vector: quantize([1, 0]) },
        { document: movie(2, { runtime: 33 }), vector: quantize([0.9, 0.1]) },
        {
          document: movie(3, { mediaType: 'tv', keywords: ['short film'] }),
          vector: quantize([1, 0]),
        },
        { document: movie(4), vector: quantize([0.9, 0.1]) },
        { document: movie(5), vector: quantize([1, 0]) },
      ]);
      await store.setKeywords('tmdb', 'movie', '4', ['short film']);
      // A real runtime takes precedence over a contradictory catalog label.
      await store.setKeywords('tmdb', 'movie', '1', ['short film']);
      const inferred = await service.search('cozy animated short films', {});
      const explicit = await service.search(
        'cozy animated',
        {},
        undefined,
        undefined,
        { shortFilmsOnly: true }
      );
      for (const result of [inferred, explicit])
        assert.deepEqual(
          result.matches.map(({ document }) => document.sourceId).sort(),
          ['2', '4']
        );
      assert.equal(inferred.inferredFilters?.mediaType, 'short');
      assert.equal(explicit.inferredFilters?.mediaType, undefined);

      const movies = await service.search('cozy animated short films', {
        mediaType: 'movie',
      });
      assert.equal(movies.inferredFilters?.mediaType, undefined);
      assert.ok(
        movies.matches.some(({ document }) => document.sourceId === '1')
      );

      const exactFeature = await service.search(
        'Film 1',
        {},
        undefined,
        undefined,
        { shortFilmsOnly: true }
      );
      assert.ok(
        !exactFeature.matches.some(({ document }) => document.sourceId === '1')
      );
    },
    {
      async describe() {
        return { topic: 'cozy animated', format: 'short' };
      },
    }
  );
});

it('uses ratings for comparably relevant results without burying a stronger plot', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, { voteAverage: 5, voteCount: 400 }),
        vector: quantize([0.8, 0.6]),
      },
      {
        document: movie(2, { voteAverage: 8, voteCount: 400 }),
        vector: quantize([0.8, 0.6]),
      },
      {
        document: movie(3, { voteAverage: 0, voteCount: 0 }),
        vector: quantize([1, 0]),
      },
    ]);
    const result = await service.search('a traveler reaches a village', {});
    assert.deepEqual(
      result.matches.slice(0, 3).map(({ document }) => document.sourceId),
      ['3', '2', '1']
    );
  });
});

it('includes title matches alongside semantic plot matches', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, {
          title: 'Scary Movie',
          runtime: 95,
          voteCount: 1200,
        }),
        vector: quantize([0, 1]),
      },
      {
        document: movie(2, {
          overview: 'A woman seeks an antidote.',
          voteCount: 0,
        }),
        vector: quantize([1, 0]),
      },
      { document: movie(3, { voteCount: 10000 }), vector: quantize([0.65, 1]) },
      {
        document: movie(4, {
          title: 'A distant island',
          voteCount: 1500,
          card: { id: 4, originalTitle: '遠い島' },
        }),
        vector: quantize([0.65, 1]),
      },
    ]);
    const named = await service.search('Scary Movie', {});
    assert.ok(
      named.matches.some(
        ({ document, methods }) =>
          document.sourceId === '1' && methods?.includes('lexical')
      )
    );
    assert.ok(named.matches.length > 1);
    const original = await service.search('遠い島', {});
    assert.ok(
      original.matches.some(({ document }) => document.sourceId === '4')
    );
    assert.equal(
      (await service.search('a woman seeks an antidote', {})).matches[0]
        .document.sourceId,
      '2'
    );
  });
});

it('ranks a selective whole-title match alongside semantic candidates', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, { title: 'The Quiet Observatory' }),
        vector: quantize([0.94, 0.34]),
      },
      {
        document: movie(2, {
          title: 'Under a Thousand Stars',
          genreIds: [28],
          voteCount: 100,
        }),
        vector: quantize([1, 0]),
      },
    ]);
    const query = 'the quiet observatory';
    const { matches } = await service.search(query, {});
    assert.deepEqual(
      matches.map(({ document }) => document.sourceId),
      ['1', '2']
    );
    assert.ok(matches[0].methods?.includes('lexical'));
    const filtered = await service.search(query, { genre: 28 });
    assert.equal(filtered.matches[0]?.document.sourceId, '2');
  });
});

it('runs topic retrieval when a low-evidence title exactly matches a broad query', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, { title: 'Superhero', voteCount: 5 }),
        vector: quantize([0.3, 0.7]),
      },
      {
        document: movie(2, {
          title: 'Masked Defender',
          voteCount: 800,
          overview: 'A superhero saves a city.',
        }),
        vector: quantize([1, 0]),
      },
    ]);
    const result = await service.search('superhero', {});
    assert.equal(result.matches[0]?.document.sourceId, '2');
    assert.ok(result.matches.some(({ document }) => document.sourceId === '1'));
  });
});

it('uses language and release-year constraints and honors manual edits and clears', async () => {
  const query = '90s Japanese animated movies';
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        {
          document: movie(1, { originalLanguage: 'ja', year: 1998 }),
          vector: quantize([1, 0]),
        },
        {
          document: movie(2, { originalLanguage: 'ja', year: 2001 }),
          vector: quantize([1, 0]),
        },
        {
          document: movie(3, { originalLanguage: 'en', year: 1999 }),
          vector: quantize([1, 0]),
        },
        {
          document: movie(4, {
            originalLanguage: 'ja',
            year: 1997,
            genreIds: [28],
          }),
          vector: quantize([1, 0]),
        },
      ]);
      const original = await service.search(query, {});
      assert.deepEqual(
        original.matches.map(({ document }) => document.sourceId),
        ['1']
      );
      assert.deepEqual(original.inferredFilters, {
        mediaType: 'movie',
        genre: 16,
        originalLanguage: 'ja',
        yearFrom: 1990,
        yearTo: 1999,
      });

      const edited = await service.search(query, {
        yearFrom: 2000,
        language: 'ja',
      });
      assert.deepEqual(
        edited.matches.map(({ document }) => document.sourceId),
        ['2']
      );
      assert.equal(edited.inferredFilters?.yearTo, undefined);
      assert.equal(edited.inferredFilters?.originalLanguage, undefined);

      const cleared = await service.search(query, {}, undefined, undefined, {
        ignoreInferred: ['originalLanguage'],
      });
      assert.deepEqual(
        cleared.matches.map(({ document }) => document.sourceId).sort(),
        ['1', '3']
      );
      assert.equal(cleared.inferredFilters?.originalLanguage, undefined);
    },
    {
      async describe() {
        return {
          topic: 'animated',
          format: 'movie',
          genreHint: 16,
          originalLanguage: 'ja',
          yearFrom: 1990,
          yearTo: 1999,
        };
      },
    }
  );
});

it('passes equivalent requested formats to search and reranking as filters', async () => {
  const traces = { embedding: [] as string[], rerank: [] as string[] };
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1), vector: quantize([1, 0]) },
        { document: movie(2), vector: quantize([0.95, 0.05]) },
        { document: movie(3, { mediaType: 'tv' }), vector: quantize([1, 0]) },
      ]);
      const single = await service.search('cozy animated movie', {});
      const many = await service.search('cozy animated movies', {});
      await store.upsertBatch([
        {
          document: movie(4, { title: 'Scary Movie', voteCount: 1200 }),
          vector: quantize([0.3, 0.7]),
        },
      ]);
      const exact = await service.search('Scary Movie', {});
      assert.ok(
        exact.matches.some(({ document }) => document.sourceId === '4')
      );
      assert.equal(single.inferredFilters?.mediaType, 'movie');
      assert.deepEqual(many, single);
      assert.ok(
        single.matches.every(({ document }) => document.mediaType === 'movie')
      );
      assert.deepEqual(traces.embedding, [
        'task: search result | query: cozy animated',
        'task: search result | query: cozy animated',
        'task: search result | query: Scary Movie',
      ]);
      assert.deepEqual(traces.rerank, [
        'cozy animated',
        'cozy animated',
        'Scary Movie',
      ]);
    },
    {
      async describe(topic) {
        return topic === 'Scary Movie'
          ? { topic }
          : { topic: 'cozy animated', format: 'movie', genreHint: 16 };
      },
    },
    traces
  );
});

it('uses a slow format decision before filling a short-film result list', async () => {
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1, { runtime: 15 }), vector: quantize([1, 0]) },
        { document: movie(2, { runtime: 90 }), vector: quantize([1, 0]) },
      ]);
      const { inferredFilters, matches } = await service.search(
        'short films about a hidden village',
        {},
        undefined,
        undefined,
        undefined,
        performance.now() + 1_900
      );
      assert.equal(inferredFilters?.mediaType, 'short');
      assert.deepEqual(
        matches.map(({ document }) => document.sourceId),
        ['1']
      );
    },
    {
      async describe() {
        await delay(750);
        return { topic: 'hidden village', format: 'short' };
      },
    }
  );
});

it('returns catalog matches when optional query interpretation stalls', async () => {
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1), vector: quantize([1, 0]) },
      ]);
      const { matches } = await service.search(
        'hidden village',
        {},
        undefined,
        undefined,
        undefined,
        performance.now() + 230
      );
      assert.equal(matches[0]?.document.sourceId, '1');
      assert.ok(matches[0]?.methods?.includes('lexical'));
    },
    {
      describe: async () => new Promise<never>(() => {}),
    }
  );
});

it('returns the original catalog order when reranking stalls', async () => {
  let reranked = false;
  await withCatalog(
    async (service, store) => {
      await store.upsertBatch([
        { document: movie(1), vector: quantize([1, 0]) },
        { document: movie(2), vector: quantize([0, 1]) },
      ]);
      const { matches } = await service.search(
        'hidden village',
        {},
        undefined,
        undefined,
        undefined,
        performance.now() + 500
      );
      assert.equal(reranked, true);
      assert.deepEqual(
        matches.map(({ document }) => document.sourceId),
        ['1', '2']
      );
    },
    {
      describe: async () => undefined,
      rerank: async () => {
        reranked = true;
        return new Promise<never>(() => {});
      },
    }
  );
});

async function withCatalog(
  run: (service: SmartSearchService, store: SmartStore) => Promise<void>,
  model?: Pick<CatalogDecisions, 'describe'> &
    Partial<Pick<CatalogDecisions, 'rerank'>>,
  trace?: { embedding: string[]; rerank: string[] }
) {
  const directory = await mkdtemp(path.join(tmpdir(), 'seerr-catalog-search-'));
  const store = new SmartStore(path.join(directory, 'index.sqlite3'));
  let serviceOpenedStore = false;
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed(texts) {
        trace?.embedding.push(...texts);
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
    () => {
      serviceOpenedStore = true;
      return store;
    },
    model
      ? {
          available: true,
          describe: model.describe,
          rerank:
            model.rerank ??
            (async (topic, matches) => {
              trace?.rerank.push(topic);
              return matches;
            }),
          stop() {},
        }
      : undefined
  );
  const settings = getSettings().main;
  const refresh = settings.smartSearchRefreshInterval;
  settings.smartSearchRefreshInterval = 'manual';
  try {
    await store.initialize();
    await run(service, store);
  } finally {
    settings.smartSearchRefreshInterval = refresh;
    if (serviceOpenedStore) await service.close();
    else await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it('keeps a requested exact title visible even when its audience rating is poor', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, {
          title: 'The Lantern Hour',
          overview: 'The Lantern Hour follows the operator of a lighthouse.',
          voteAverage: 4,
          voteCount: 1000,
        }),
        vector: quantize([1, 0]),
      },
      {
        document: movie(2, {
          title: 'The Lighthouse Hour',
          overview: 'The operator tells the story of The Lantern Hour.',
          voteAverage: 8,
          voteCount: 1000,
        }),
        vector: quantize([1, 0]),
      },
    ]);
    const result = await service.search('The Lantern Hour', {});
    assert.equal(result.matches[0]?.document.sourceId, '1');
    assert.ok(result.matches.some(({ document }) => document.sourceId === '2'));
  });
});
