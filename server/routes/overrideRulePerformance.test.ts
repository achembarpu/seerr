import ExternalAPI from '@server/api/externalapi';
import { MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import OverrideRule from '@server/entity/OverrideRule';
import { User } from '@server/entity/User';
import type { RadarrSettings, SonarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import request from 'supertest';
import overrideRoutes from './overrideRule';

setupTestDb();

for (const type of [MediaType.MOVIE, MediaType.TV]) {
  it(`evaluates ${type} advanced request rules from compact metadata`, async (t) => {
    const settings = getSettings();
    const previousRadarr = settings.radarr;
    const previousSonarr = settings.sonarr;
    const server = { id: 5, isDefault: true, is4k: false, tags: [] };
    if (type === MediaType.MOVIE)
      settings.radarr = [server as unknown as RadarrSettings];
    else settings.sonarr = [server as unknown as SonarrSettings];
    t.after(() => {
      settings.radarr = previousRadarr;
      settings.sonarr = previousSonarr;
    });
    const admin = await getRepository(User).findOneByOrFail({ id: 1 });
    await getRepository(OverrideRule).save(
      new OverrideRule({
        ...(type === MediaType.MOVIE
          ? { radarrServiceId: 5 }
          : { sonarrServiceId: 5 }),
        genre: '18',
        language: 'en',
        keywords: '321',
        rootFolder: '/matched',
      })
    );
    const get = t.mock.method(
      ExternalAPI.prototype as unknown as {
        get: (
          endpoint: string,
          config: { params: Record<string, unknown> }
        ) => Promise<unknown>;
      },
      'get',
      async () => ({
        id: 9823500,
        external_ids: {},
        genres: [{ id: 18 }],
        original_language: 'en',
        keywords:
          type === MediaType.MOVIE
            ? { keywords: [{ id: 321 }] }
            : { results: [{ id: 321 }] },
        seasons: [],
      })
    );
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = admin;
      next();
    });
    app.use('/override', overrideRoutes);
    const res = await request(app).post('/override/advancedRequest').send({
      mediaType: type,
      is4k: false,
      tmdbId: 9823500,
      requestUser: admin.id,
      requestId: null,
      serviceId: 5,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.rootFolder, '/matched');
    const [endpoint, config] = get.mock.calls[0].arguments as unknown as [
      string,
      { params: Record<string, unknown> },
    ];
    assert.equal(endpoint, `/${type}/9823500`);
    assert.equal(config.params.append_to_response, 'keywords,external_ids');
  });
}
