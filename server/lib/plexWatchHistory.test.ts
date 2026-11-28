import { MediaServerType } from '@server/constants/server';
import dataSource, { getRepository } from '@server/datasource';
import { PlexWatchHistory } from '@server/entity/PlexWatchHistory';
import { User } from '@server/entity/User';
import { getSettings } from '@server/lib/settings';
import userRoutes from '@server/routes/user';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import plexWatchHistory from './plexWatchHistory';

const now = Math.floor(Date.now() / 1000);
const day = 24 * 60 * 60;
const accountId = 12;
const play = (fields: Record<string, unknown> = {}) => ({
  accountID: accountId,
  type: 'movie',
  ratingKey: '100',
  librarySectionID: '1',
  viewedAt: now - 1000,
  ...fields,
});
const historyRequests: { since: number; offset: number }[] = [];
const metadataKeys: string[] = [];
let plays: ReturnType<typeof play>[] = [];
let holdHistory = false;
let plexServer: Server;
let viewer: User;

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { id: Number(req.header('test-user')) } as User;
  next();
});
app.use('/user', userRoutes);
const validatedApp = express();
validatedApp.use(express.json());
validatedApp.use((req, _res, next) => {
  req.user = { id: Number(req.header('test-user')) } as User;
  next();
});
validatedApp.use(
  OpenApiValidator.middleware({
    apiSpec: path.resolve('seerr-api.yml'),
    validateRequests: true,
    validateSecurity: false,
  })
);
validatedApp.use('/api/v1/user', userRoutes);

const statusUrl = (userId: number) =>
  `/user/${userId}/settings/plex-watch-history`;

before(async () => {
  await dataSource.initialize();
  const users = getRepository(User);
  await users.save(
    new User({
      id: 1,
      email: 'owner@example.test',
      avatar: '',
      plexId: 101,
      plexUsername: 'owner',
      plexToken: 'owner-token',
    })
  );
  viewer = await users.save(
    new User({
      id: 2,
      email: 'viewer@example.test',
      avatar: '',
      plexId: 102,
      plexUsername: 'Viewer',
      plexToken: 'viewer-token',
    })
  );
  const plex = express();
  plex.get('/', (req, res) => {
    assert.equal(req.header('x-plex-token'), 'owner-token');
    res.json({ MediaContainer: { machineIdentifier: 'our-plex' } });
  });
  plex.get('/accounts', (req, res) => {
    assert.equal(req.header('x-plex-token'), 'owner-token');
    res.json({
      MediaContainer: {
        Account: [
          { id: 1, name: 'owner' },
          { id: accountId, name: 'viewer' },
        ],
      },
    });
  });
  plex.get('/status/sessions/history/all', (req, res) => {
    assert.equal(req.header('x-plex-token'), 'viewer-token');
    assert.equal(req.query.accountID, String(accountId));
    const since = Number(req.query['viewedAt>']);
    const offset = Number(req.header('x-plex-container-start'));
    const size = Number(req.header('x-plex-container-size'));
    historyRequests.push({ since, offset });
    if (holdHistory) return;
    const eligible = plays.filter(({ viewedAt }) => viewedAt > since);
    const Metadata = eligible.slice(offset, offset + size);
    res.json({
      MediaContainer: {
        Metadata,
        offset,
        size: Metadata.length,
        totalSize: eligible.length,
      },
    });
  });
  plex.get('/library/metadata/:id', (req, res) => {
    assert.equal(req.header('x-plex-token'), 'viewer-token');
    metadataKeys.push(req.params.id);
    res.json({
      MediaContainer: {
        Metadata: [
          {
            type: req.params.id === '200' ? 'show' : 'movie',
            Guid: [{ id: `tmdb://${req.params.id}` }],
          },
        ],
      },
    });
  });
  plexServer = plex.listen(0, '127.0.0.1');
  await once(plexServer, 'listening');
  const settings = getSettings();
  settings.main.mediaServerType = MediaServerType.PLEX;
  Object.assign(settings.plex, {
    ip: '127.0.0.1',
    port: (plexServer.address() as AddressInfo).port,
    useSsl: false,
    machineId: 'our-plex',
    libraries: [
      { id: '1', name: 'Movies and shows', enabled: true, type: 'movie' },
    ],
  });
});

after(async () => {
  await plexWatchHistory.close();
  plexServer?.closeAllConnections();
  plexServer?.close();
  if (dataSource.isInitialized) await dataSource.destroy();
});

it('requires the user’s own opt-in, imports 90 days and advances an incremental cursor', async () => {
  const ownUrl = statusUrl(viewer.id);
  const ownGet = () =>
    request(app).get(ownUrl).set('test-user', String(viewer.id));
  const ownPut = (enabled: boolean) =>
    request(app)
      .put(ownUrl)
      .set('test-user', String(viewer.id))
      .send({ enabled });
  await request(app).get(ownUrl).set('test-user', '1').expect(403);
  await request(app)
    .put(ownUrl)
    .set('test-user', '1')
    .send({ enabled: true })
    .expect(403);
  await ownGet().expect(200, {
    available: true,
    enabled: false,
    indexWithTmdb: false,
    state: 'off',
    count: 0,
  });
  assert.equal(historyRequests.length, 0);

  plays = [
    play({
      type: 'episode',
      ratingKey: '301',
      grandparentKey: '/library/metadata/200',
      viewedAt: now - 500,
    }),
    play({
      type: 'episode',
      ratingKey: '302',
      grandparentKey: '/library/metadata/200',
      viewedAt: now - 600,
    }),
    ...Array.from({ length: 100 }, () => play()),
    play({ ratingKey: '999', viewedAt: now - 91 * day }),
    play({ ratingKey: '555', librarySectionID: '3' }),
  ];
  await ownPut(true).expect(200);
  await plexWatchHistory.sync(viewer.id);
  assert.equal((await ownGet().expect(200)).body.state, 'ready');
  assert.deepEqual(
    historyRequests.map(({ offset }) => offset),
    [0, 100]
  );
  assert.ok(Math.abs(historyRequests[0].since - (now - 90 * day)) < 10);
  assert.deepEqual(metadataKeys.sort(), ['100', '200']);
  assert.deepEqual(await plexWatchHistory.titles(viewer), [
    { type: 'tv', id: '200', viewedAt: now - 500 },
    { type: 'movie', id: '100', viewedAt: now - 1000 },
  ]);
  assert.equal((await ownGet()).body.indexWithTmdb, false);
  assert.deepEqual(await plexWatchHistory.indexableTitles(viewer.id), []);
  const indexingUrl = `${ownUrl}/tmdb-indexing`;
  let scheduled = 0;
  const unsubscribeEnabled = plexWatchHistory.onIndexingEnabled((userId) => {
    assert.equal(userId, viewer.id);
    scheduled++;
  });
  await request(validatedApp)
    .put(`/api/v1${indexingUrl}`)
    .set('test-user', '1')
    .send({ enabled: true })
    .expect(403);
  await request(validatedApp)
    .put(`/api/v1${indexingUrl}`)
    .set('test-user', String(viewer.id))
    .send({ enabled: 'yes' })
    .expect(400);
  await request(validatedApp)
    .put(`/api/v1${indexingUrl}`)
    .set('test-user', String(viewer.id))
    .send({ enabled: true })
    .expect(200);
  assert.equal((await ownGet()).body.indexWithTmdb, true);
  assert.equal(scheduled, 1);
  assert.deepEqual(await plexWatchHistory.indexingUsers(), [viewer.id]);
  assert.equal((await plexWatchHistory.indexableTitles(viewer.id)).length, 2);
  getSettings().plex.machineId = 'another-server';
  assert.deepEqual(await plexWatchHistory.indexableTitles(viewer.id), []);
  getSettings().plex.machineId = 'our-plex';
  let revoked = 0;
  const unsubscribe = plexWatchHistory.onIndexingRevoked((userId) => {
    assert.equal(userId, viewer.id);
    revoked++;
  });
  await request(app)
    .put(indexingUrl)
    .set('test-user', String(viewer.id))
    .send({ enabled: false })
    .expect(200);
  assert.equal(revoked, 1);
  assert.deepEqual(await plexWatchHistory.indexableTitles(viewer.id), []);
  await request(app)
    .put(indexingUrl)
    .set('test-user', String(viewer.id))
    .send({ enabled: true })
    .expect(200);

  plays = [play({ ratingKey: '400', viewedAt: now - 20 })];
  await plexWatchHistory.sync(viewer.id);
  assert.ok(historyRequests.at(-1)!.since >= now - 300);
  assert.equal(scheduled, 3);
  assert.equal((await ownGet()).body.indexWithTmdb, true);
  assert.equal((await plexWatchHistory.titles(viewer))[0].id, '400');
  assert.equal((await ownGet().expect(200)).body.count, 3);

  // A provider response leaking another household user's data must fail closed.
  const checkpoint = (await ownGet()).body.lastSyncAt;
  plays = [play({ accountID: 1, ratingKey: '800', viewedAt: now - 10 })];
  await plexWatchHistory.sync(viewer.id);
  const failed = (await ownGet()).body;
  assert.equal(failed.state, 'error');
  assert.equal(failed.lastSyncAt, checkpoint);
  assert.equal(failed.count, 3);
  assert.ok(!metadataKeys.includes('800'));

  holdHistory = true;
  const requestsBefore = historyRequests.length;
  const active = plexWatchHistory.sync(viewer.id);
  for (let i = 0; i < 200 && historyRequests.length === requestsBefore; i++)
    await delay(5);
  assert.ok(historyRequests.length > requestsBefore);
  await ownPut(false).expect(200, {
    available: true,
    enabled: false,
    indexWithTmdb: false,
    state: 'off',
    count: 0,
  });
  await active;
  assert.equal(revoked, 2);
  unsubscribe();
  unsubscribeEnabled();
  assert.deepEqual(await plexWatchHistory.titles(viewer), []);
  assert.equal(await getRepository(PlexWatchHistory).count(), 0);
});
