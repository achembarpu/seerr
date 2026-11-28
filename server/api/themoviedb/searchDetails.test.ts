import TheMovieDb from '@server/api/themoviedb';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

describe('TMDB search card lookups', () => {
  for (const type of ['movie', 'tv'] as const) {
    it(`fetches compact ${type} request metadata and reuses full details`, async (t) => {
      const tmdb = new TheMovieDb();
      const internal = tmdb as unknown as {
        axios: { get: (url: string, config: unknown) => Promise<unknown> };
      };
      const get = t.mock.method(internal.axios, 'get', async () => ({
        data: {
          id: 9823421,
          title: 'Test Movie',
          name: 'Test Series',
          external_ids: { tvdb_id: 123 },
          genres: [{ id: 1, name: 'Drama' }],
          original_language: 'en',
          keywords: type === 'movie' ? { keywords: [] } : { results: [] },
          seasons: [{ season_number: 1, episode_count: 5 }],
          videos: { results: [] },
        },
      }));
      const loadRequest = (id: number) =>
        type === 'movie'
          ? tmdb.getMovieRequestDetails({ movieId: id, language: 'en' })
          : tmdb.getTvRequestDetails({ tvId: id, language: 'en' });
      const cold = await loadRequest(9823421);
      assert.equal(cold.external_ids.tvdb_id, 123);
      assert.deepEqual(get.mock.calls[0].arguments, [
        `/${type}/9823421`,
        {
          params: {
            language: 'en',
            append_to_response: 'keywords,external_ids',
          },
        },
      ]);
      await loadRequest(9823421);
      assert.equal(get.mock.callCount(), 1);
      const basic =
        type === 'movie'
          ? await tmdb.getMovieBasicDetails({
              movieId: 9823421,
              language: 'en',
            })
          : await tmdb.getTvBasicDetails({ tvId: 9823421, language: 'en' });
      assert.equal(
        type === 'movie'
          ? 'title' in basic && basic.title
          : 'name' in basic && basic.name,
        type === 'movie' ? 'Test Movie' : 'Test Series'
      );
      if (type === 'tv')
        await tmdb.getTvProviderKeywords({ tvId: 9823421, language: 'en' });
      assert.equal(get.mock.callCount(), 1);

      if (type === 'movie')
        await tmdb.getMovie({ movieId: 9823422, language: 'en' });
      else await tmdb.getTvShow({ tvId: 9823422, language: 'en' });
      await loadRequest(9823422);
      assert.equal(get.mock.callCount(), 2);
    });
  }

  it('uses basic details and keywords for cold TV ratings and provider lookups', async (t) => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      axios: { get: (url: string, config: unknown) => Promise<unknown> };
    };
    const get = t.mock.method(internal.axios, 'get', async (url: string) => ({
      data: url.endsWith('/keywords')
        ? { results: [{ id: 210024, name: 'anime' }] }
        : { name: 'Test', first_air_date: '2020-01-01' },
    }));
    const show = await tmdb.getTvBasicDetails({
      tvId: 9823411,
      language: 'en',
    });
    const keywords = await tmdb.getTvProviderKeywords({
      tvId: 9823411,
      language: 'en',
    });
    assert.equal(show.name, 'Test');
    assert.equal(keywords[0].id, 210024);
    await tmdb.getTvProviderKeywords({ tvId: 9823411, language: 'en' });
    assert.deepEqual(
      get.mock.calls.map(({ arguments: args }) => args),
      [
        ['/tv/9823411', { params: { language: 'en' } }],
        ['/tv/9823411/keywords', {}],
      ]
    );
  });

  it('reuses cached full TV details for ratings and provider selection', async (t) => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      axios: { get: (url: string, config: unknown) => Promise<unknown> };
    };
    const get = t.mock.method(internal.axios, 'get', async () => ({
      data: {
        name: 'Test',
        first_air_date: '2020-01-01',
        videos: { results: [] },
        keywords: { results: [{ id: 210024, name: 'anime' }] },
      },
    }));
    await tmdb.getTvShow({ tvId: 9823412, language: 'en' });
    const show = await tmdb.getTvBasicDetails({
      tvId: 9823412,
      language: 'en',
    });
    const keywords = await tmdb.getTvProviderKeywords({
      tvId: 9823412,
      language: 'en',
    });
    assert.equal(show.name, 'Test');
    assert.equal(keywords[0].id, 210024);
    assert.equal(get.mock.callCount(), 1);
  });

  it('uses a basic movie response for a cold ratings lookup', async (t) => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      axios: { get: (url: string, config: unknown) => Promise<unknown> };
    };
    const get = t.mock.method(internal.axios, 'get', async () => ({
      data: { title: 'Test', release_date: '2020-01-01', imdb_id: 'tt123' },
    }));
    const movie = await tmdb.getMovieBasicDetails({
      movieId: 9823401,
      language: 'en',
    });
    assert.equal(movie.imdb_id, 'tt123');
    assert.deepEqual(get.mock.calls[0].arguments, [
      '/movie/9823401',
      { params: { language: 'en' } },
    ]);
    await tmdb.getMovieBasicDetails({ movieId: 9823401, language: 'en' });
    assert.equal(get.mock.callCount(), 1);
  });

  it('reuses cached full movie details for ratings', async (t) => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      axios: { get: (url: string, config: unknown) => Promise<unknown> };
    };
    const get = t.mock.method(internal.axios, 'get', async () => ({
      data: {
        title: 'Test',
        release_date: '2020-01-01',
        imdb_id: 'tt123',
        videos: { results: [] },
      },
    }));
    await tmdb.getMovie({ movieId: 9823402, language: 'en' });
    const movie = await tmdb.getMovieBasicDetails({
      movieId: 9823402,
      language: 'en',
    });
    assert.equal(movie.imdb_id, 'tt123');
    assert.equal(get.mock.callCount(), 1);

    await tmdb.getMovieBasicDetails({ movieId: 9823402, language: 'fr' });
    assert.equal(get.mock.callCount(), 2);
    assert.deepEqual(get.mock.calls[1].arguments, [
      '/movie/9823402',
      { params: { language: 'fr' } },
    ]);
  });

  it('requests localized details without appended credits, trailers or providers', async () => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      get: (...args: unknown[]) => Promise<unknown>;
    };
    const get = mock.method(internal, 'get', async () => ({}));
    try {
      await tmdb.getMovieSearchDetails({ movieId: 603, language: 'ta' });
      await tmdb.getTvSearchDetails({ tvId: 1396, language: 'ml' });
      assert.deepEqual(get.mock.calls[0].arguments.slice(0, 2), [
        '/movie/603',
        { params: { language: 'ta' } },
      ]);
      assert.deepEqual(get.mock.calls[1].arguments.slice(0, 2), [
        '/tv/1396',
        { params: { language: 'ml' } },
      ]);
    } finally {
      get.mock.restore();
    }
  });

  it('requests appended keywords for Smart Search details and supports keyword-only lookups', async () => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      axios: { get: (url: string, config: unknown) => Promise<unknown> };
    };
    const movieKeywords = [{ id: 7, name: 'revenge' }];
    const tvKeywords = [{ id: 19, name: 'family' }];
    const get = mock.method(internal.axios, 'get', async (url: string) => ({
      data: url.endsWith('/keywords')
        ? url.startsWith('/movie')
          ? { keywords: movieKeywords }
          : { results: tvKeywords }
        : {},
    }));
    const { signal } = new AbortController();
    try {
      await tmdb.getSmartMovieDetails(603, 'ja', signal);
      await tmdb.getSmartTvDetails(1396, 'fr', signal);
      assert.deepEqual(
        await tmdb.getSmartKeywords('movie', 603, signal),
        movieKeywords
      );
      assert.deepEqual(
        await tmdb.getSmartKeywords('tv', 1396, signal),
        tvKeywords
      );
      assert.deepEqual(
        get.mock.calls.map((call) => call.arguments),
        [
          [
            '/movie/603',
            {
              signal,
              timeout: 30000,
              params: { language: 'ja', append_to_response: 'keywords' },
            },
          ],
          [
            '/tv/1396',
            {
              signal,
              timeout: 30000,
              params: { language: 'fr', append_to_response: 'keywords' },
            },
          ],
          ['/movie/603/keywords', { signal, timeout: 30000 }],
          ['/tv/1396/keywords', { signal, timeout: 30000 }],
        ]
      );
    } finally {
      get.mock.restore();
    }
  });

  it('passes cancellation to keyword search and discover requests', async (context) => {
    const tmdb = new TheMovieDb();
    const internal = tmdb as unknown as {
      get: (
        endpoint: string,
        options: { signal?: AbortSignal }
      ) => Promise<unknown>;
    };
    const get = context.mock.method(
      internal,
      'get',
      async (endpoint: string, options: { signal?: AbortSignal }) => ({
        endpoint,
        options,
      })
    );
    const { signal } = new AbortController();
    await tmdb.searchKeyword({ query: 'barber', page: 2, signal });
    await tmdb.getDiscoverMovies({ keywords: '123', signal });
    await tmdb.getDiscoverTv({ keywords: '123', signal });
    assert.deepEqual(
      get.mock.calls.map(({ arguments: [endpoint, options] }) => [
        endpoint,
        options.signal,
      ]),
      [
        ['/search/keyword', signal],
        ['/discover/movie', signal],
        ['/discover/tv', signal],
      ]
    );
  });
});
