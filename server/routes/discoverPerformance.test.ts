import ExternalAPI from '@server/api/externalapi';
import Media from '@server/entity/Media';
import express from 'express';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import request from 'supertest';
import discoverRoutes from './discover';

describe('discovery metadata requests', () => {
  for (const type of ['movies', 'tv']) {
    it(`fetches ${type} results and keyword names concurrently`, async (t) => {
      let inFlight = 0;
      let maxInFlight = 0;
      t.mock.method(
        ExternalAPI.prototype as unknown as {
          get: (endpoint: string) => Promise<unknown>;
        },
        'get',
        async (endpoint: string) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 30));
          inFlight--;
          if (endpoint.startsWith('/keyword/')) {
            const id = Number(endpoint.split('/').at(-1));
            return { id, name: `Keyword ${id}` };
          }
          return { page: 1, total_pages: 1, total_results: 0, results: [] };
        }
      );
      t.mock.method(Media, 'getRelatedMedia', async () => []);
      const app = express();
      app.use('/discover', discoverRoutes);

      const res = await request(app)
        .get(`/discover/${type}`)
        .query({ keywords: '12,34' });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(maxInFlight, 3);
      assert.deepStrictEqual(res.body.keywords, [
        { id: 12, name: 'Keyword 12' },
        { id: 34, name: 'Keyword 34' },
      ]);
      assert.deepStrictEqual(res.body.results, []);
    });
  }

  for (const [path, metadataKey] of [
    ['/movies/studio/42', 'studio'],
    ['/tv/network/42', 'network'],
  ]) {
    it(`fetches ${metadataKey} details alongside its titles`, async (t) => {
      let inFlight = 0;
      let maxInFlight = 0;
      t.mock.method(
        ExternalAPI.prototype as unknown as {
          get: (endpoint: string) => Promise<unknown>;
        },
        'get',
        async (endpoint: string) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 30));
          inFlight--;
          if (endpoint.startsWith('/discover/')) {
            return { page: 1, total_pages: 1, total_results: 0, results: [] };
          }
          return {
            id: 42,
            name: 'Test',
            logo_path: null,
            origin_country: 'US',
          };
        }
      );
      t.mock.method(Media, 'getRelatedMedia', async () => []);
      const app = express();
      app.use('/discover', discoverRoutes);

      const res = await request(app).get(`/discover${path}`);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(maxInFlight, 2);
      assert.strictEqual(res.body[metadataKey].name, 'Test');
      assert.deepStrictEqual(res.body.results, []);
    });
  }
});
