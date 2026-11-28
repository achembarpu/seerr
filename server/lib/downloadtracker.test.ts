import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, it } from 'node:test';

import { MediaType } from '@server/constants/media';
import Media from '@server/entity/Media';
import downloadTracker from '@server/lib/downloadtracker';
import {
  getSettings,
  type RadarrSettings,
  type SonarrSettings,
} from '@server/lib/settings';

const settings = getSettings();
const originalRadarr = settings.radarr;
const originalSonarr = settings.sonarr;
let server: http.Server;
let radarrQueue: Record<string, unknown>[];
let sonarrQueue: Record<string, unknown>[];
let failRadarr = false;
const calls: string[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.startsWith('/radarr/api/v3/queue')) {
      if (failRadarr) {
        res.writeHead(503).end('{}');
      } else {
        res.end(JSON.stringify({ records: radarrQueue }));
      }
    } else if (req.url?.startsWith('/radarr-other/api/v3/queue')) {
      res.end(
        JSON.stringify({
          records: [
            {
              movieId: 42,
              downloadId: 'other-server',
              size: 1,
              sizeleft: 1,
              status: 'downloading',
              timeleft: '',
              title: 'other',
              estimatedCompletionTime: '2099-01-01T00:00:00.000Z',
            },
          ],
        })
      );
    } else if (req.url?.startsWith('/sonarr/api/v3/queue')) {
      res.end(JSON.stringify({ records: sonarrQueue }));
    } else {
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const common = {
    hostname: '127.0.0.1',
    port,
    apiKey: 'test',
    useSsl: false,
    syncEnabled: true,
  };
  settings.radarr = [
    { ...common, id: 11, name: 'Radarr', baseUrl: '/radarr' },
    { ...common, id: 12, name: 'Radarr duplicate', baseUrl: '/radarr' },
    { ...common, id: 13, name: 'Other Radarr', baseUrl: '/radarr-other' },
    {
      ...common,
      id: 14,
      name: 'Disabled Radarr',
      baseUrl: '/radarr',
      syncEnabled: false,
    },
  ] as RadarrSettings[];
  settings.sonarr = [
    { ...common, id: 21, name: 'Sonarr', baseUrl: '/sonarr' },
    { ...common, id: 22, name: 'Sonarr duplicate', baseUrl: '/sonarr' },
  ] as SonarrSettings[];
});

after(async () => {
  settings.radarr = originalRadarr;
  settings.sonarr = originalSonarr;
  await downloadTracker.resetDownloadTracker();
  server.closeAllConnections();
  server.close();
});

it('indexes refreshed queues by server and title, preserving all matching downloads', async () => {
  const queueItem = (downloadId: string) => ({
    downloadId,
    size: 1000,
    sizeleft: 500,
    status: 'downloading',
    timeleft: '00:10:00',
    title: downloadId,
    estimatedCompletionTime: '2099-01-01T00:00:00.000Z',
  });
  radarrQueue = [
    { ...queueItem('movie-a'), movieId: 42 },
    { ...queueItem('other'), movieId: 7 },
    { ...queueItem('movie-b'), movieId: 42 },
  ];
  sonarrQueue = [
    {
      ...queueItem('episode-a'),
      seriesId: 42,
      episode: { seasonNumber: 1, episodeNumber: 1 },
    },
    {
      ...queueItem('episode-b'),
      seriesId: 42,
      episode: { seasonNumber: 1, episodeNumber: 2 },
    },
  ];
  await downloadTracker.updateDownloads();

  const movie = downloadTracker.getMovieProgress(11, 42);
  assert.deepEqual(
    movie.map((item) => item.downloadId),
    ['movie-a', 'movie-b']
  );
  assert.ok(movie.every((item) => item.mediaType === MediaType.MOVIE));
  assert.deepEqual(downloadTracker.getMovieProgress(12, 42), movie);
  assert.deepEqual(
    downloadTracker.getMovieProgress(13, 42).map((item) => item.downloadId),
    ['other-server']
  );
  assert.deepEqual(downloadTracker.getMovieProgress(14, 42), []);
  assert.deepEqual(downloadTracker.getMovieProgress(11, Number.NaN), []);
  const media = new Media();
  media.mediaType = MediaType.MOVIE;
  media.serviceId = 11;
  media.externalServiceId = 42;
  media.serviceId4k = 13;
  media.externalServiceId4k = 42;
  media.getDownloadingItem();
  assert.deepEqual(
    media.downloadStatus?.map((item) => item.downloadId),
    ['movie-a', 'movie-b']
  );
  assert.deepEqual(
    media.downloadStatus4k?.map((item) => item.downloadId),
    ['other-server']
  );
  assert.deepEqual(
    downloadTracker
      .getSeriesProgress(21, 42)
      .map((item) => item.episode?.episodeNumber),
    [1, 2]
  );
  assert.deepEqual(
    downloadTracker.getSeriesProgress(22, 42),
    downloadTracker.getSeriesProgress(21, 42)
  );
  assert.deepEqual(downloadTracker.getMovieProgress(99, 42), []);
  assert.deepEqual(downloadTracker.getSeriesProgress(21, 7), []);
  assert.equal(
    calls.filter((call) => call.includes('/radarr/api/v3/queue')).length,
    1
  );
  assert.equal(
    calls.filter((call) => call.includes('/sonarr/api/v3/queue')).length,
    1
  );

  movie.pop();
  assert.equal(downloadTracker.getMovieProgress(11, 42).length, 2);
  radarrQueue = [{ ...queueItem('new'), movieId: 8 }];
  sonarrQueue = [];
  await downloadTracker.updateDownloads();
  assert.deepEqual(downloadTracker.getMovieProgress(11, 42), []);
  assert.deepEqual(
    downloadTracker.getMovieProgress(12, 8).map((item) => item.downloadId),
    ['new']
  );
  assert.deepEqual(downloadTracker.getSeriesProgress(21, 42), []);

  failRadarr = true;
  await downloadTracker.updateDownloads();
  assert.deepEqual(
    downloadTracker.getMovieProgress(11, 8).map((item) => item.downloadId),
    ['new']
  );
  await downloadTracker.resetDownloadTracker();
  assert.deepEqual(downloadTracker.getMovieProgress(11, 8), []);
});
