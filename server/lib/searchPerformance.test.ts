import assert from 'node:assert/strict';
import { it } from 'node:test';

import ExternalAPI from '@server/api/externalapi';
import TheMovieDb from '@server/api/themoviedb';
import { findSearchProvider } from './search';

it('uses lightweight localized metadata for direct TMDB searches', async (t) => {
  const calls: { endpoint: string; params: Record<string, unknown> }[] = [];
  t.mock.method(
    ExternalAPI.prototype as unknown as {
      get: (
        endpoint: string,
        config: { params: Record<string, unknown> }
      ) => Promise<unknown>;
    },
    'get',
    async (endpoint: string, config: { params: Record<string, unknown> }) => {
      calls.push({ endpoint, params: config.params });
      if (endpoint === '/movie/42') {
        return { id: 42, title: 'Film', genres: [], overview: 'Film overview' };
      }
      if (endpoint === '/tv/42') {
        return {
          id: 42,
          name: 'Series',
          genres: [],
          overview: 'Series overview',
        };
      }
      if (endpoint === '/person/42') {
        return { id: 42, name: 'Person', popularity: 1, adult: false };
      }
      throw new Error(`Unexpected endpoint ${endpoint}`);
    }
  );

  const provider = findSearchProvider('tmdb:42');
  assert.ok(provider);
  const result = await provider.search({
    id: '42',
    language: 'fr',
    tmdb: new TheMovieDb(),
  });
  assert.deepEqual(
    result.results.map((item) => item.media_type),
    ['movie', 'tv', 'person']
  );
  assert.deepEqual(calls, [
    { endpoint: '/movie/42', params: { language: 'fr' } },
    { endpoint: '/tv/42', params: { language: 'fr' } },
    { endpoint: '/person/42', params: { language: 'fr' } },
  ]);
});

it('keeps successful direct results when one title type is unavailable', async (t) => {
  t.mock.method(
    ExternalAPI.prototype as unknown as {
      get: (endpoint: string) => Promise<unknown>;
    },
    'get',
    async (endpoint: string) => {
      if (endpoint === '/movie/42')
        return { id: 42, title: 'Film', genres: [] };
      if (endpoint === '/person/42') return { id: 42, name: 'Person' };
      throw new Error('Not found');
    }
  );
  const provider = findSearchProvider('tmdb:42');
  assert.ok(provider);
  const result = await provider.search({
    id: '42',
    language: 'en',
    tmdb: new TheMovieDb(),
  });
  assert.deepEqual(
    result.results.map((item) => item.media_type),
    ['movie', 'person']
  );
  assert.equal(result.total_results, 2);
});
