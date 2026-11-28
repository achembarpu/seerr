import { MediaStatus, MediaType } from '@server/constants/media';
import dataSource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { MetadataSource, SmartDocument } from './types';

it('reconciles shared library entries before an up-to-date catalog skips its refresh', async () => {
  await dataSource.initialize();
  const settings = getSettings().main;
  const previousInterval = settings.smartSearchRefreshInterval;
  settings.smartSearchRefreshInterval = 'daily';
  const store = new SmartStore(':memory:');
  const fetched: string[] = [];
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne(type, id) {
      fetched.push(`${type}:${id}`);
      return {
        source: 'tmdb',
        sourceId: id,
        mediaType: type,
        title: `Title ${id}`,
        overview: 'A spy finds a mystery.',
        originalLanguage: 'en',
        year: 2020,
        genreIds: [],
        voteAverage: 7,
        voteCount: 50,
        popularity: 1,
        card: {},
      } as SmartDocument;
    },
    async fetchPage() {
      throw new Error('Unexpected historical scan');
    },
    async fetchChanges() {
      throw new Error('Unexpected catalog refresh');
    },
  };
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed(text: string[]) {
      return text.map(() => [1, 0]);
    },
  };
  const service = new SmartSearchService(
    () => true,
    engine,
    source,
    () => store
  );
  try {
    await getRepository(Media).insert([
      { mediaType: MediaType.MOVIE, tmdbId: 1, status: MediaStatus.AVAILABLE },
      {
        mediaType: MediaType.TV,
        tmdbId: 2,
        status4k: MediaStatus.PARTIALLY_AVAILABLE,
      },
      { mediaType: MediaType.MOVIE, tmdbId: 3, status: MediaStatus.PENDING },
    ]);
    await store.initialize();
    await store.setState('lastUpdated', new Date().toISOString().slice(0, 10));
    await store.setState('lastRefreshAt', new Date().toISOString());
    service.start();
    for (let attempt = 0; attempt < 200 && service.status().indexing; attempt++)
      await delay(10);
    assert.equal(service.status().error, undefined);
    assert.deepEqual(fetched.sort(), ['movie:1', 'tv:2']);
    assert.ok(await store.find('tmdb', 'movie', '1'));
    assert.ok(await store.find('tmdb', 'tv', '2'));
    assert.equal(await store.find('tmdb', 'movie', '3'), undefined);
  } finally {
    await service.close();
    settings.smartSearchRefreshInterval = previousInterval;
    await dataSource.destroy();
  }
});
