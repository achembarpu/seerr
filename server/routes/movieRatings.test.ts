import ExternalAPI from '@server/api/externalapi';
import IMDBRadarrProxy from '@server/api/rating/imdbRadarrProxy';
import RottenTomatoes from '@server/api/rating/rottentomatoes';
import express from 'express';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import request from 'supertest';
import movieRoutes from './movie';

describe('GET /movie/:id/ratingscombined', () => {
  it('fetches IMDb and Rotten Tomatoes ratings concurrently', async (t) => {
    t.mock.method(
      ExternalAPI.prototype as unknown as { get: () => Promise<unknown> },
      'get',
      async () => ({
        id: 1,
        title: 'Test Movie',
        release_date: '2020-01-01',
        imdb_id: 'tt1234567',
        videos: { results: [{ type: 'Trailer', key: 'trailer' }] },
      })
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const delay = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight--;
    };
    t.mock.method(RottenTomatoes.prototype, 'getMovieRatings', async () => {
      await delay();
      return {
        title: 'Test Movie',
        url: 'https://example.test/rt',
        criticsRating: 'Fresh',
        criticsScore: 80,
        audienceRating: 'Upright',
        audienceScore: 85,
        year: 2020,
      };
    });
    t.mock.method(IMDBRadarrProxy.prototype, 'getMovieRatings', async () => {
      await delay();
      return {
        title: 'Test Movie',
        url: 'https://example.test/imdb',
        criticsScore: 8,
        criticsScoreCount: 100,
      };
    });

    const app = express();
    app.use('/movie', movieRoutes);
    const res = await request(app).get('/movie/1/ratingscombined');

    assert.strictEqual(res.status, 200);
    assert.strictEqual(maxInFlight, 2);
    assert.strictEqual(res.body.rt.criticsScore, 80);
    assert.strictEqual(res.body.imdb.criticsScore, 8);
  });
});
