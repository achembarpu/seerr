import TheMovieDb from '@server/api/themoviedb';
import type { TmdbExternalIdResponse } from '@server/api/themoviedb/interfaces';
import Media from '@server/entity/Media';
import searchIndex from '@server/lib/searchIndex/service';
import smartSearch from '@server/lib/smartSearch/service';
import express from 'express';
import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import searchRoutes from './search';

const app = express();
app.use('/search', searchRoutes);
const indexMock = mock.method(
  searchIndex,
  'search',
  async (): ReturnType<typeof searchIndex.search> => [
    {
      source: 'imdb' as const,
      sourceId: 'tt10687070',
      mediaType: 'movie' as const,
      title: 'Mandela',
      originalTitle: 'Mandela',
      popularity: 100,
      score: 0.9,
    },
    {
      source: 'imdb' as const,
      sourceId: 'tt2',
      mediaType: 'movie' as const,
      title: 'Mandela',
      originalTitle: 'Mandela',
      popularity: 10,
      score: 0.9,
    },
  ]
);
const findMock = mock.method(
  TheMovieDb.prototype,
  'getByExternalId',
  async () =>
    ({
      movie_results: [
        {
          id: 806067,
          media_type: 'movie',
          title: 'Mandela',
          adult: false,
          video: false,
          release_date: '2021-01-01',
          original_language: 'ta',
          original_title: 'Mandela',
          genre_ids: [],
          overview: 'A village election',
          popularity: 1,
          vote_average: 1,
          vote_count: 1,
        },
      ],
      tv_results: [],
      person_results: [],
    }) as TmdbExternalIdResponse
);
const mediaMock = mock.method(Media, 'getRelatedMedia', async () => []);
after(() => {
  indexMock.mock.restore();
  findMock.mock.restore();
  mediaMock.mock.restore();
});

describe('local title suggestions', () => {
  it('returns a deduplicated media suggestion for a misspelled title', async () => {
    const response = await request(app)
      .get('/search/suggestions')
      .query({ query: 'mandla' })
      .expect(200);
    assert.equal(response.body.results.length, 1);
    assert.equal(response.body.results[0].id, 806067);
    assert.equal(response.body.results[0].mediaType, 'movie');
    assert.equal(response.body.results[0].matchScore, 0.9);
  });
  it('reuses localized cards but still looks up current media status', async () => {
    const resolveCount = findMock.mock.callCount();
    const mediaCount = mediaMock.mock.callCount();
    for (const query of ['mandel', 'mandella']) {
      await request(app)
        .get('/search/suggestions')
        .query({ query, language: 'fr' })
        .expect(200);
    }
    assert.equal(findMock.mock.callCount() - resolveCount, 2);
    assert.equal(mediaMock.mock.callCount() - mediaCount, 2);
    await request(app)
      .get('/search/suggestions')
      .query({ query: 'mandel', language: 'ta' })
      .expect(200);
    assert.equal(findMock.mock.callCount() - resolveCount, 4);
  });

  it('shares in-flight catalog lookups across different autocomplete queries', async () => {
    const original = TheMovieDb.prototype.getByExternalId;
    const slow = mock.method(
      TheMovieDb.prototype,
      'getByExternalId',
      async function (
        this: TheMovieDb,
        ...args: Parameters<TheMovieDb['getByExternalId']>
      ) {
        await delay(40);
        return original.apply(this, args);
      }
    );
    try {
      const [first, second] = await Promise.all(
        ['mandl', 'mandla'].map((query) =>
          request(app)
            .get('/search/suggestions')
            .query({ query, language: 'de' })
            .expect(200)
        )
      );
      assert.deepEqual(first.body, second.body);
      // The fixture returns two catalog IDs for each spelling.
      assert.equal(slow.mock.callCount(), 2);
    } finally {
      slow.mock.restore();
    }
  });

  it('uses the indexed card for TMDB title matches when available', async () => {
    const previous = indexMock.mock.calls.length;
    const card = { id: 806067, mediaType: 'movie', title: 'Mandela' };
    const indexedCards = mock.method(
      smartSearch,
      'indexedTitleCards',
      async () => [{ sourceId: '806067', card }]
    );
    const remote = mock.method(
      TheMovieDb.prototype,
      'getMovieSearchDetails',
      async () => {
        throw new Error('unexpected remote lookup');
      }
    );
    indexMock.mock.mockImplementationOnce(
      async () => [
        {
          source: 'tmdb-movie' as const,
          sourceId: '806067',
          mediaType: 'movie' as const,
          title: 'Mandela',
          originalTitle: 'Mandela',
          popularity: 100,
          score: 0.9,
        },
      ],
      previous
    );
    try {
      const response = await request(app)
        .get('/search/suggestions')
        .query({ query: 'mandel', language: 'en' })
        .expect(200);
      assert.deepEqual(response.body.results, [{ ...card, matchScore: 0.9 }]);
      assert.equal(remote.mock.callCount(), 0);
    } finally {
      indexedCards.mock.restore();
      remote.mock.restore();
    }
  });

  it('does not wait for unused TV cards when movies fill the results', async () => {
    let releaseTv!: () => void;
    const tvReady = new Promise<void>((resolve) => {
      releaseTv = resolve;
    });
    const indexedCards = mock.method(
      smartSearch,
      'indexedTitleCards',
      async (type: 'movie' | 'tv', ids: string[]) => {
        if (type === 'tv') {
          await tvReady;
          return [];
        }
        return ids.map((sourceId) => ({
          sourceId,
          card: { id: Number(sourceId), mediaType: 'movie', title: sourceId },
        }));
      }
    );
    const remoteTv = mock.method(
      TheMovieDb.prototype,
      'getTvSearchDetails',
      async () => {
        throw new Error('unexpected remote lookup');
      }
    );
    indexMock.mock.mockImplementationOnce(
      async () => [
        ...Array.from({ length: 15 }, (_, index) => ({
          source: 'tmdb-movie' as const,
          sourceId: String(700000 + index),
          mediaType: 'movie' as const,
          title: `Movie ${index}`,
          originalTitle: `Movie ${index}`,
          popularity: 1,
          score: 0.9,
        })),
        {
          source: 'tmdb-tv' as const,
          sourceId: '800000',
          mediaType: 'tv' as const,
          title: 'Series',
          originalTitle: 'Series',
          popularity: 1,
          score: 0.8,
        },
      ],
      indexMock.mock.callCount()
    );
    const response = request(app)
      .get('/search/suggestions')
      .query({ query: 'independent lookup', language: 'en' })
      .then((result) => result);
    try {
      const completed = await Promise.race([
        response.then(() => true),
        delay(1000).then(() => false),
      ]);
      assert.equal(completed, true, 'movie results waited for TV lookup');
      const result = await response;
      assert.equal(result.status, 200);
      assert.equal(result.body.results.length, 15);
    } finally {
      releaseTv();
      await response.catch(() => undefined);
      await delay(0);
      indexedCards.mock.restore();
      remoteTv.mock.restore();
    }
    assert.equal(remoteTv.mock.callCount(), 0);
  });

  it('accepts two-character titles in scripts that use short words', async () => {
    const calls = indexMock.mock.callCount();
    await request(app)
      .get('/search/suggestions')
      .query({ query: '기생' })
      .expect(200);
    assert.equal(indexMock.mock.callCount(), calls + 1);
  });

  it('returns ready matches when a higher-ranked card stalls', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = TheMovieDb.prototype.getByExternalId;
    const remote = mock.method(
      TheMovieDb.prototype,
      'getByExternalId',
      async function (
        this: TheMovieDb,
        ...args: Parameters<TheMovieDb['getByExternalId']>
      ) {
        if (args[0].externalId === 'tt10687070') await stalled;
        return original.apply(this, args);
      }
    );
    try {
      const response = await request(app)
        .get('/search/suggestions')
        .query({ query: 'mandla', language: 'es' })
        .timeout(4000)
        .expect(200);
      assert.equal(response.body.incomplete, true);
      assert.equal(response.body.results.length, 1);
      assert.equal(response.body.results[0].id, 806067);
      assert.equal(remote.mock.callCount(), 2);
    } finally {
      release();
      await delay(0);
      remote.mock.restore();
    }
  });

  it('ends a stalled title index request with a retryable error', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const indexCall = indexMock.mock.callCount();
    indexMock.mock.mockImplementationOnce(async () => {
      await stalled;
      return [];
    }, indexCall);
    try {
      await request(app)
        .get('/search/suggestions')
        .query({ query: 'stalled index' })
        .timeout(4000)
        .expect(503);
      assert.equal(indexMock.mock.calls[indexCall].arguments[2]?.aborted, true);
    } finally {
      release();
    }
  });

  it('does not call the index for short input', async () => {
    const calls = indexMock.mock.callCount();
    await request(app)
      .get('/search/suggestions')
      .query({ query: 'm' })
      .expect(200);
    assert.equal(indexMock.mock.callCount(), calls);
  });

  it('uses the year to filter fuzzy results and keeps it out of the index query', async () => {
    const calls = indexMock.mock.callCount();
    const response = await request(app)
      .get('/search/suggestions')
      .query({ query: 'mandla (2020)' })
      .expect(200);
    assert.deepEqual(response.body.results, []);
    assert.equal(indexMock.mock.calls[calls].arguments[0], 'mandla');
    const matching = await request(app)
      .get('/search/suggestions')
      .query({ query: 'mandla (2021)' })
      .expect(200);
    assert.equal(matching.body.results[0].id, 806067);
  });
});

it('passes normal search and pagination directly to TMDB, including people', async () => {
  const tmdb = TheMovieDb.prototype as unknown as {
    get: (...args: unknown[]) => Promise<unknown>;
  };
  const get = mock.method(tmdb, 'get', async () => ({
    page: 3,
    total_pages: 5,
    total_results: 50,
    results: [
      {
        id: 42,
        media_type: 'person',
        name: 'An Actor',
        popularity: 1,
        adult: false,
        known_for: [],
      },
    ],
  }));
  try {
    const response = await request(app)
      .get('/search')
      .query({ query: 'example', page: '3', language: 'ta' })
      .expect(200);
    assert.equal(response.body.page, 3);
    assert.equal(response.body.results[0].mediaType, 'person');
    assert.equal(get.mock.callCount(), 1);
    const config = get.mock.calls[0].arguments[1] as {
      params: unknown;
      signal?: AbortSignal;
    };
    assert.deepEqual(config.params, {
      query: 'example',
      page: 3,
      include_adult: false,
      language: 'ta',
    });
    assert.ok(config.signal);
  } finally {
    get.mock.restore();
  }
});

it('reports a provider error separately from zero matches', async (t) => {
  t.mock.method(
    TheMovieDb.prototype as unknown as { get: () => Promise<unknown> },
    'get',
    async () => {
      throw new Error('provider is offline');
    }
  );
  await request(app)
    .get('/search')
    .query({ query: 'example' })
    .expect('Retry-After', '1')
    .expect(503);
});

it('cancels the provider if regular title search stalls', async (t) => {
  let upstreamSignal: AbortSignal | undefined;
  t.mock.method(
    TheMovieDb.prototype as unknown as {
      get: (path: string, config: { signal: AbortSignal }) => Promise<unknown>;
    },
    'get',
    async (_path: string, { signal }: { signal: AbortSignal }) => {
      upstreamSignal = signal;
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
      throw new Error('provider request cancelled');
    }
  );
  await request(app)
    .get('/search')
    .query({ query: 'example' })
    .timeout(5000)
    .expect(503);
  assert.equal(upstreamSignal?.aborted, true);
});
