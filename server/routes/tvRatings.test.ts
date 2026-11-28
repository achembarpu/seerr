import ExternalAPI from '@server/api/externalapi';
import RottenTomatoes from '@server/api/rating/rottentomatoes';
import express from 'express';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import request from 'supertest';
import tvRoutes from './tv';

it('looks up TV ratings using only basic series metadata', async (t) => {
  const lookup = t.mock.method(
    ExternalAPI.prototype as unknown as {
      get: (
        url: string,
        config: { params: Record<string, unknown> }
      ) => Promise<unknown>;
    },
    'get',
    async () => ({ name: 'Test Series', first_air_date: '2020-01-01' })
  );
  const ratings = t.mock.method(
    RottenTomatoes.prototype,
    'getTVRatings',
    async () => ({
      title: 'Test Series',
      url: 'https://example.test/rt',
      criticsRating: 'Fresh',
      criticsScore: 80,
      audienceRating: 'Upright',
      audienceScore: 85,
      year: 2020,
    })
  );
  const app = express();
  app.use('/tv', tvRoutes);
  const res = await request(app).get('/tv/9823413/ratings');
  assert.equal(res.status, 200);
  assert.equal(res.body.criticsScore, 80);
  assert.deepEqual(ratings.mock.calls[0].arguments, ['Test Series', 2020]);
  const [url, config] = lookup.mock.calls[0].arguments as unknown as [
    string,
    { params: Record<string, unknown> },
  ];
  assert.equal(url, '/tv/9823413');
  assert.ok(!('append_to_response' in config.params));
});
