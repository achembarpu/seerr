import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import dataSource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import { User } from '@server/entity/User';
import { UserSettings } from '@server/entity/UserSettings';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import { seedUserSettings } from '@server/test/userSettings';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { checkUser } from './auth';

setupTestDb();

const app = express();
app.use(
  session({ secret: 'test-secret', resave: false, saveUninitialized: false })
);
app.get('/session/:id', (req, res) => {
  req.session.userId = Number(req.params.id);
  res.sendStatus(204);
});
app.use(checkUser);
app.get('/probe', (req, res) => {
  res.json({
    id: req.user?.id ?? null,
    displayName: req.user?.displayName,
    locale: req.locale,
    settingsLocale: req.user?.settings?.locale,
    requestCount: req.user?.requestCount,
    canRequest: req.user?.hasPermission(Permission.REQUEST),
    passwordLoaded: req.user ? Object.hasOwn(req.user, 'password') : false,
    plexTokenLoaded: req.user ? Object.hasOwn(req.user, 'plexToken') : false,
  });
});

describe('checkUser', () => {
  it('loads a session user and settings in one user query while retaining request counts', async () => {
    const user = await seedUserSettings('demo@seerr.dev');
    const media = await getRepository(Media).save(
      new Media({
        tmdbId: 12345,
        mediaType: MediaType.MOVIE,
        status: MediaStatus.UNKNOWN,
        status4k: MediaStatus.UNKNOWN,
      })
    );
    await getRepository(MediaRequest).save(
      new MediaRequest({
        media,
        requestedBy: user,
        type: MediaType.MOVIE,
        status: MediaRequestStatus.PENDING,
        is4k: false,
      }),
      { listeners: false }
    );
    const agent = request.agent(app);
    assert.equal((await agent.get(`/session/${user.id}`)).status, 204);

    const runner = dataSource.createQueryRunner();
    const originalQuery = runner.query.bind(runner);
    const queries: string[] = [];
    const queryMock = mock.method(
      runner,
      'query',
      async (...args: Parameters<typeof runner.query>) => {
        queries.push(args[0]);
        return originalQuery(...args);
      }
    );
    try {
      const res = await agent.get('/probe');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        id: user.id,
        displayName: 'demo',
        locale: 'de',
        settingsLocale: 'de',
        requestCount: 1,
        canRequest: true,
        passwordLoaded: false,
        plexTokenLoaded: false,
      });
      assert.equal(queries.length, 2);
    } finally {
      queryMock.mock.restore();
    }

    await getRepository(User).update(user.id, { permissions: 0 });
    assert.ok(user.settings);
    await getRepository(UserSettings).update(user.settings.id, {
      locale: 'fr',
    });
    const changed = await agent.get('/probe');
    assert.equal(changed.body.locale, 'fr');
    assert.equal(changed.body.canRequest, false);
  });

  it('honors API key user selection and falls back to a session for an invalid key', async () => {
    const settings = getSettings();
    const originalKey = settings.main.apiKey;
    settings.main.apiKey = 'test-api-key';
    try {
      const demo = await seedUserSettings('demo@seerr.dev');
      const agent = request.agent(app);
      await agent.get(`/session/${demo.id}`);
      const owner = await agent.get('/probe').set('X-API-Key', 'test-api-key');
      assert.equal(owner.body.id, 1);
      const selected = await agent
        .get('/probe')
        .set('X-API-Key', 'test-api-key')
        .set('X-API-User', String(demo.id));
      assert.equal(selected.body.id, demo.id);
      assert.equal(selected.body.locale, 'de');
      const missing = await agent
        .get('/probe')
        .set('X-API-Key', 'test-api-key')
        .set('X-API-User', '999999');
      assert.equal(missing.body.id, null);
      const sessionUser = await agent
        .get('/probe')
        .set('X-API-Key', 'wrong-key');
      assert.equal(sessionUser.body.id, demo.id);
    } finally {
      settings.main.apiKey = originalKey;
    }
  });
});
