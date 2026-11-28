import assert from 'node:assert/strict';
import { it } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import type { AxiosInstance } from 'axios';

for (const type of ['movie', 'tv'] as const) {
  it(`shares concurrent ${type} discovery cache misses`, async () => {
    let calls = 0;
    const clients = Array.from({ length: 10 }, () => {
      const client = new TheMovieDb();
      const axios = (client as unknown as { axios: AxiosInstance }).axios;
      axios.defaults.adapter = async (config) => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          data: { page: 1, total_pages: 1, total_results: 0, results: [] },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      };
      return client;
    });
    const results = await Promise.all(
      clients.map((client) =>
        type === 'movie'
          ? client.getDiscoverMovies({ genre: '987654321', language: 'en' })
          : client.getDiscoverTv({ genre: '987654321', language: 'en' })
      )
    );
    assert.equal(calls, 1);
    assert.equal(results.length, 10);
    assert.ok(results.every((result) => result.results.length === 0));
  });
}
