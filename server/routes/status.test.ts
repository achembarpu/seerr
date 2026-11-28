import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';

import GithubAPI from '@server/api/github';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import * as appVersion from '@server/utils/appVersion';
import restartFlag from '@server/utils/restartFlag';
import express from 'express';
import request from 'supertest';
import routes from './index';

setupTestDb();

const getVersion = mock.method(
  appVersion,
  'getAppVersion',
  () => 'develop-old'
);
const getCommit = mock.method(appVersion, 'getCommitTag', () => 'old');
const isRestartRequired = mock.method(restartFlag, 'isSet', () => false);
const getCommits = mock.method(
  GithubAPI.prototype,
  'getSeerrCommits',
  async () => []
);
const app = express();
app.use('/api/v1', routes);

after(() => {
  getVersion.mock.restore();
  getCommit.mock.restore();
  isRestartRequired.mock.restore();
  getCommits.mock.restore();
});
beforeEach(() => getCommits.mock.resetCalls());

describe('GET /status update checks', () => {
  it('does not contact GitHub or return update fields when explicitly disabled', async () => {
    const res = await request(app).get(
      '/api/v1/status?checkUpdateAvailable=false'
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(getCommits.mock.callCount(), 0);
    assert.ok(!('updateAvailable' in res.body));
    assert.ok(!('commitsBehind' in res.body));
  });

  it('checks GitHub when explicitly enabled', async () => {
    const res = await request(app).get(
      '/api/v1/status?checkUpdateAvailable=true'
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(getCommits.mock.callCount(), 1);
    assert.equal(res.body.updateAvailable, false);
  });

  for (const enabled of [false, true]) {
    it(`defaults to the ${enabled} version-check setting`, async () => {
      const settings = getSettings();
      const original = settings.main.versionCheck;
      settings.main.versionCheck = enabled;
      try {
        const res = await request(app).get('/api/v1/status');
        assert.equal(res.status, 200, res.text);
        assert.equal(getCommits.mock.callCount(), Number(enabled));
        assert.equal('updateAvailable' in res.body, enabled);
      } finally {
        settings.main.versionCheck = original;
      }
    });
  }
});
