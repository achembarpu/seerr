import { mkdtemp, rm } from 'fs/promises';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import os from 'os';
import path from 'path';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { MetadataSource, SmartDocument } from './types';

it('persists an explicitly fetched seed and reuses it after restart', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-seed-'));
  const file = path.join(directory, 'smart.sqlite');
  const document: SmartDocument = {
    source: 'tmdb',
    sourceId: '12',
    mediaType: 'movie',
    title: 'Example',
    overview: 'A detective solves a mystery.',
    originalLanguage: 'en',
    year: 2020,
    genreIds: [],
    voteAverage: 7,
    voteCount: 100,
    popularity: 1,
    card: { id: 12 },
  };
  let fetches = 0;
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      fetches++;
      return document;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const makeService = () =>
    new SmartSearchService(
      () => true,
      engine,
      source,
      () => new SmartStore(file)
    );
  const first = makeService();
  const second = makeService();
  try {
    await first['open']();
    assert.equal(
      (await first['seed']('movie', '12'))?.document.title,
      'Example'
    );
    await first.close();
    await second['open']();
    assert.equal(
      (await second['seed']('movie', '12', true))?.document.title,
      'Example'
    );
    assert.equal(fetches, 1);
  } finally {
    await first.close();
    await second.close();
    await rm(directory, { recursive: true, force: true });
  }
});
