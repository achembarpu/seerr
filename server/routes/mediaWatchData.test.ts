import TautulliAPI from '@server/api/tautulli';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { User } from '@server/entity/User';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import request from 'supertest';
import mediaRoutes from './media';

setupTestDb();

describe('GET /media/:id/watch_data', () => {
  it('loads standard and 4K watch data concurrently', async (t) => {
    const config = getSettings().tautulli;
    const original = { ...config };
    Object.assign(config, {
      hostname: 'localhost',
      port: 8181,
      apiKey: 'test',
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const delay = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight--;
    };
    t.mock.method(
      TautulliAPI.prototype,
      'getMediaWatchStats',
      async (key: string) => {
        await delay();
        return [
          {
            query_days: 0,
            total_time: 0,
            total_plays: key === 'standard' ? 10 : 4,
          },
          {
            query_days: 7,
            total_time: 0,
            total_plays: key === 'standard' ? 3 : 1,
          },
        ];
      }
    );
    t.mock.method(
      TautulliAPI.prototype,
      'getMediaWatchUsers',
      async (key: string) => {
        await delay();
        return key === 'standard'
          ? [
              {
                user_id: 42,
                friendly_name: 'admin',
                username: 'admin',
                user_thumb: '',
                total_plays: 10,
                total_time: 0,
              },
            ]
          : [];
      }
    );

    try {
      const user = await getRepository(User).findOneOrFail({
        where: { email: 'admin@seerr.dev' },
      });
      user.plexId = 42;
      await getRepository(User).save(user);
      const media = await getRepository(Media).save(
        new Media({
          mediaType: MediaType.MOVIE,
          tmdbId: 12345,
          status: MediaStatus.AVAILABLE,
          ratingKey: 'standard',
          ratingKey4k: '4k',
        }),
        { listeners: false }
      );
      const app = express();
      app.use((req, _res, next) => {
        req.user = user;
        next();
      });
      app.use('/media', mediaRoutes);

      const res = await request(app).get(`/media/${media.id}/watch_data`);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(maxInFlight, 4);
      assert.strictEqual(res.body.data.playCount, 10);
      assert.strictEqual(res.body.data.playCount7Days, 3);
      assert.strictEqual(res.body.data.playCount30Days, 0);
      assert.strictEqual(res.body.data.users[0].id, user.id);
      assert.strictEqual(res.body.data4k.playCount, 4);
      assert.strictEqual(res.body.data4k.playCount7Days, 1);
      assert.deepStrictEqual(res.body.data4k.users, []);
    } finally {
      for (const key of Object.keys(config) as (keyof typeof config)[]) {
        delete config[key];
      }
      Object.assign(config, original);
    }
  });
});
