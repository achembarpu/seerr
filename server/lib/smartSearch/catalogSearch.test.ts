import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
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

it('uses authoritative mood tags even when the synopsis and vectors are identical', async () => {
  await withCatalog(async (service, store) => {
    await store.upsert(movie(1), quantize([1, 0]));
    await store.upsert(movie(2), quantize([1, 0]));
    await store.setKeywords('tmdb', 'movie', '2', ['light-hearted', 'gentle']);
    const results = await service.search('cozy animated movie', {
      mediaType: 'movie',
      genre: 16,
    });
    assert.equal(results[0].document.sourceId, '2');
    assert.ok(results[0].methods?.includes('tmdb-keyword'));
  });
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
    const ids = (await service.search('cozy animated short films', {}))
      .map(({ document }) => document.sourceId)
      .sort();
    assert.deepEqual(ids, ['2', '4']);
  });
});

it('uses romance and comedy metadata together and keeps explicit filters', async () => {
  await withCatalog(async (service, store) => {
    await store.upsertBatch([
      {
        document: movie(1, { genreIds: [12, 35, 10751], voteCount: 9999 }),
        vector: quantize([1, 0]),
      },
      {
        document: movie(2, {
          genreIds: [35, 10749],
          keywords: ['romantic comedy'],
        }),
        vector: quantize([0, 1]),
      },
      {
        document: movie(3, { genreIds: [35, 10749], year: 2011 }),
        vector: quantize([1, 0]),
      },
      { document: movie(4, { genreIds: [10749] }), vector: quantize([1, 0]) },
    ]);
    const results = await service.search('romantic comedy movie', {
      yearFrom: 2015,
    });
    assert.deepEqual(
      results.map(({ document }) => document.sourceId),
      ['2']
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
      (await service.search('Scary Movie', {}))[0].document.sourceId,
      '1'
    );
    assert.equal(
      (await service.search('遠い島', {}))[0].document.sourceId,
      '4'
    );
    assert.equal(
      (await service.search('a woman seeks an antidote', {}))[0].document
        .sourceId,
      '2'
    );
  });
});

async function withCatalog(
  run: (service: SmartSearchService, store: SmartStore) => Promise<void>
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
    }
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
