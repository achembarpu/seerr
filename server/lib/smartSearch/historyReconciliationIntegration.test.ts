import { MediaServerType } from '@server/constants/server';
import dataSource, { getRepository } from '@server/datasource';
import { PlexWatchHistory } from '@server/entity/PlexWatchHistory';
import { User } from '@server/entity/User';
import plexWatchHistory from '@server/lib/plexWatchHistory';
import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SmartSearchService } from './service';
import { SmartStore } from './store';
import type { MetadataSource } from './types';

it('requires the owner’s opt-in and honors manual refresh', async () => {
  await dataSource.initialize();
  const settings = getSettings();
  const oldInterval = settings.main.smartSearchRefreshInterval;
  const oldServer = settings.main.mediaServerType;
  const oldMachine = settings.plex.machineId;
  settings.main.smartSearchRefreshInterval = 'daily';
  settings.main.mediaServerType = MediaServerType.PLEX;
  settings.plex.machineId = 'test-server';
  const store = new SmartStore(':memory:');
  const calls: string[] = [];
  let manualRefresh = false;
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne(type, id) {
      calls.push(`${type}:${id}`);
      return {
        source: 'tmdb',
        sourceId: id,
        mediaType: type,
        title: 'Watched',
        overview: 'A spy solves a mystery.',
        originalLanguage: 'en',
        year: 2020,
        genreIds: [],
        voteAverage: 7,
        voteCount: 10,
        popularity: 1,
        card: {},
      };
    },
    async fetchPage() {
      throw new Error('Unexpected catalog scan');
    },
    async fetchChanges() {
      if (manualRefresh) return { ids: [], totalPages: 0 };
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
    await getRepository(User).save(
      new User({
        id: 7,
        email: 'viewer@example.test',
        avatar: '',
        plexId: 42,
        plexUsername: 'viewer',
        plexToken: 'test',
      })
    );
    await getRepository(PlexWatchHistory).insert({
      userId: 7,
      plexId: 42,
      serverId: 'test-server',
      revision: 'revision',
      lastSyncAt: null,
      failed: false,
      indexWithTmdb: false,
      titles: [
        { type: 'movie', id: '77', viewedAt: Math.floor(Date.now() / 1000) },
      ],
    });
    await store.initialize();
    await store.setState('lastUpdated', new Date().toISOString().slice(0, 10));
    await store.setState('lastRefreshAt', new Date().toISOString());
    service.start();
    for (let attempt = 0; attempt < 200 && service.status().indexing; attempt++)
      await delay(10);
    assert.deepEqual(calls, []);
    assert.equal(await plexWatchHistory.setIndexWithTmdb(7, true), true);
    for (
      let attempt = 0;
      attempt < 200 && (!calls.length || service.status().indexing);
      attempt++
    )
      await delay(10);
    assert.deepEqual(calls, ['movie:77']);
    assert.ok(await store.find('tmdb', 'movie', '77'));
    await plexWatchHistory.setIndexWithTmdb(7, false);
    await getRepository(PlexWatchHistory).update(
      { userId: 7 },
      {
        titles: [
          { type: 'movie', id: '78', viewedAt: Math.floor(Date.now() / 1000) },
        ],
      }
    );
    settings.main.smartSearchRefreshInterval = 'manual';
    service.reconfigure();
    assert.equal(await plexWatchHistory.setIndexWithTmdb(7, true), true);
    await delay(100);
    assert.deepEqual(calls, ['movie:77']);
    manualRefresh = true;
    assert.equal(service.refreshNow(), true);
    for (
      let attempt = 0;
      attempt < 200 && (calls.length < 2 || service.status().indexing);
      attempt++
    )
      await delay(10);
    assert.deepEqual(calls, ['movie:77', 'movie:78']);
    assert.ok(await store.find('tmdb', 'movie', '78'));
  } finally {
    await service.close();
    settings.main.smartSearchRefreshInterval = oldInterval;
    settings.main.mediaServerType = oldServer;
    settings.plex.machineId = oldMachine;
    await dataSource.destroy();
  }
});
