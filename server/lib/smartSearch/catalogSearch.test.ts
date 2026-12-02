import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import type { CatalogQueryPlan } from './queryInterpreter';
import { SmartSearchService } from './service';
import { asksForShortFilms } from './shortFilmQuery';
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

it('distinguishes short-film format from a feature about short films', () => {
  assert.equal(
    asksForShortFilms('feature films about making short films'),
    false
  );
  assert.equal(
    asksForShortFilms('cozy animated short films about friendship'),
    true
  );
  assert.equal(asksForShortFilms('cortometrajes animados sobre amistad'), true);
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

it('uses interpreted tags only from the actual catalog and honors user format choices', async () => {
  let calls = 0;
  const plan: CatalogQueryPlan = {
    format: 'tv',
    genreIds: [],
    tags: ['bookshop', 'dreamlike'],
  };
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
          document: movie(2, { card: { id: 2, originalTitle: '遠い島' } }),
          vector: quantize([1, 0]),
        },
        {
          document: movie(3, { mediaType: 'tv' }),
          vector: quantize([0.75, 0.25]),
        },
      ]);
      await store.setKeywords('tmdb', 'tv', '1', ['book-shop']);
      const query = 'Une série un peu onirique dans une librairie';
      const result = await service.search(query, {});
      assert.equal(result.inferredFormat, 'tv');
      assert.equal(result.matches[0].document.sourceId, '1');
      assert.deepEqual(result.matches[0].topics, ['book-shop']);
      assert.ok(
        result.matches.every(({ document }) => document.mediaType === 'tv')
      );

      const explicit = await service.search(query, { mediaType: 'movie' });
      assert.equal(explicit.inferredFormat, undefined);
      assert.ok(
        explicit.matches.every(({ document }) => document.mediaType === 'movie')
      );

      const allFormats = await service.search(query, {}, undefined, undefined, {
        inferMediaType: false,
      });
      assert.equal(allFormats.inferredFormat, undefined);
      assert.ok(
        allFormats.matches.some(
          ({ document }) => document.mediaType === 'movie'
        )
      );

      calls = 0;
      assert.equal(
        (await service.search('Film 2', {})).matches[0].document.sourceId,
        '2'
      );
      assert.equal(
        (await service.search('遠い島', {})).matches[0].document.sourceId,
        '2'
      );
      assert.equal(calls, 0);
    },
    async () => {
      calls++;
      return plan;
    }
  );
});

it('returns only supported shorts for a short-film request', async () => {
  await withCatalog(async (service, store) => {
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
    const ids = (await service.search('cozy animated short films', {})).matches
      .map(({ document }) => document.sourceId)
      .sort();
    assert.deepEqual(ids, ['2', '4']);
  });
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

it('pins exact catalog titles and keeps a strong obscure plot match eligible', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, { title: 'Scary Movie', runtime: 95 }),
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
          card: { id: 4, originalTitle: '遠い島' },
        }),
        vector: quantize([0.65, 1]),
      },
    ]);
    assert.equal(
      (await service.search('Scary Movie', {})).matches[0].document.sourceId,
      '1'
    );
    assert.equal(
      (await service.search('遠い島', {})).matches[0].document.sourceId,
      '4'
    );
    assert.equal(
      (await service.search('a woman seeks an antidote', {})).matches[0]
        .document.sourceId,
      '2'
    );
  });
});

async function withCatalog(
  run: (service: SmartSearchService, store: SmartStore) => Promise<void>,
  interpret?: () => Promise<CatalogQueryPlan>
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
    () => {
      serviceOpenedStore = true;
      return store;
    },
    interpret ? { interpret, stop() {} } : undefined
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
