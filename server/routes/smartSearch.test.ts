import Media from '@server/entity/Media';
import smartSearch, {
  SimilarTitlesTimeout,
} from '@server/lib/smartSearch/service';
import type { SmartMatch } from '@server/lib/smartSearch/store';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, it, mock } from 'node:test';
import request from 'supertest';
import searchRoutes from './search';

const app = express();
app.use(
  OpenApiValidator.middleware({
    apiSpec: path.resolve('seerr-api.yml'),
    validateRequests: true,
    validateSecurity: false,
  })
);
app.use((req, _res, next) => {
  if (req.header('test-user')) req.user = { id: 1 } as typeof req.user;
  next();
});
app.use('/api/v1/search', searchRoutes);
const status = mock.method(smartSearch, 'status', () => ({
  enabled: true,
  phase: 'ready' as const,
  indexing: false,
  count: 1,
  cursor: undefined,
  error: undefined,
  nextRefreshAt: undefined,
  downloadBytes: 0,
  downloadTotal: 1,
}));
const searchResult = {
  matches: [
    {
      score: 0.9,
      document: {
        source: 'tmdb',
        sourceId: '1',
        mediaType: 'movie' as const,
        title: 'Example',
        overview: 'A mystery',
        originalLanguage: 'fr',
        year: 2020,
        genreIds: [9648],
        voteAverage: 7,
        voteCount: 20,
        popularity: 2,
        card: {
          id: 1,
          mediaType: 'movie',
          title: 'Example',
          originalTitle: 'Example',
          overview: 'A mystery',
          genreIds: [9648],
          originalLanguage: 'fr',
          voteAverage: 7,
          voteCount: 20,
          popularity: 2,
          adult: false,
          video: false,
          releaseDate: '2020-01-01',
        },
      },
    },
  ],
  inferredFilters: {
    mediaType: 'movie' as const,
    originalLanguage: 'ja',
    yearFrom: 1990,
    yearTo: 1999,
    genre: 16,
  },
};
const search = mock.method(smartSearch, 'search', async () => searchResult);
const similar = mock.method(
  smartSearch,
  'similar',
  async (): Promise<SmartMatch[]> => []
);
const related = mock.method(Media, 'getRelatedMedia', async () => []);
after(() => {
  status.mock.restore();
  search.mock.restore();
  similar.mock.restore();
  related.mock.restore();
});

it('waits for warmup before marking the first query ready', async (t) => {
  let finish!: () => void;
  let entered!: () => void;
  const warming = new Promise<void>((resolve) => (finish = resolve));
  const started = new Promise<void>((resolve) => (entered = resolve));
  const warm = t.mock.method(smartSearch, 'warmUp', () => {
    entered();
    return warming;
  });
  const url = '/api/v1/search/smart/warmup';
  await request(app).post(url).expect(401);
  assert.equal(warm.mock.callCount(), 0);

  let responded = false;
  const pending = request(app)
    .post(url)
    .set('test-user', '1')
    .expect(204)
    .then(() => {
      responded = true;
    });
  try {
    await started;
    assert.equal(responded, false);
  } finally {
    finish();
    await pending;
  }
  assert.equal(warm.mock.callCount(), 1);
});

it('reports pending readiness without searching or returning an empty result list', async (t) => {
  t.mock.method(smartSearch, 'searchNeedsWarmup', () => true);
  const warm = t.mock.method(smartSearch, 'warmUp', async () => undefined);
  const previous = search.mock.callCount();
  const response = await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'cozy animated movie' })
    .expect(202);
  assert.deepEqual(response.body, { enabled: true, warming: true });
  assert.equal(warm.mock.callCount(), 1);
  assert.equal(search.mock.callCount(), previous);
});

it('passes structured filters through the validated smart search endpoint', async () => {
  const response = await request(app)
    .get('/api/v1/search/smart')
    .query({
      query: 'a mystery',
      mediaType: 'movie',
      originalLanguage: 'fr',
      minRating: 7,
      yearFrom: 2019,
    })
    .expect(200);
  assert.equal(response.body.results[0].title, 'Example');
  assert.deepEqual(search.mock.calls[0].arguments[1], {
    mediaType: 'movie',
    language: 'fr',
    yearFrom: 2019,
    yearTo: undefined,
    genre: undefined,
    minRating: 7,
    minVotes: undefined,
  });
  await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'test', minRating: 11 })
    .expect(400);
});

it('passes explicit filters and controls for inferred filters to local search', async () => {
  const response = await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'cozy animated movie' })
    .expect(200);
  assert.deepEqual(response.body.inferredFilters, searchResult.inferredFilters);
  await request(app)
    .get('/api/v1/search/smart')
    .query({
      query: 'cozy animated movie',
      mediaType: 'tv',
      genre: 18,
      ignoreInferred: 'mediaType,genre,yearTo',
    })
    .expect(200);
  const arguments_ = search.mock.calls.at(-1)?.arguments;
  assert.equal(arguments_?.[1]?.mediaType, 'tv');
  assert.equal(arguments_?.[1]?.genre, 18);
  assert.deepEqual(arguments_?.[4], {
    ignoreInferred: ['mediaType', 'genre', 'yearTo'],
  });
});

it('keeps the first real Gemma request open while the catalog starts', async (t) => {
  const previous = process.env.SEERR_SMART_SEARCH_GEMMA;
  process.env.SEERR_SMART_SEARCH_GEMMA = '1';
  const warm = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  t.mock.method(smartSearch, 'searchNeedsWarmup', () => true);
  t.mock.method(smartSearch, 'warmUp', () => {
    entered.resolve();
    return warm.promise;
  });
  const before = search.mock.callCount();
  const started = performance.now();
  const pending = request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'quiet movies about friendship' })
    .expect(200)
    .then(() => undefined);
  try {
    await entered.promise;
    assert.equal(search.mock.callCount(), before);
    warm.resolve();
    await pending;
    assert.equal(search.mock.callCount(), before + 1);
    const deadline = search.mock.calls.at(-1)?.arguments[5];
    assert.ok(typeof deadline === 'number' && deadline >= started + 30_000);
  } finally {
    warm.resolve();
    if (previous === undefined) delete process.env.SEERR_SMART_SEARCH_GEMMA;
    else process.env.SEERR_SMART_SEARCH_GEMMA = previous;
  }
});

it('accepts Short films as an explicit type on Smart Search', async () => {
  await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'cozy animation', mediaType: 'short' })
    .expect(200);
  assert.equal(search.mock.calls.at(-1)?.arguments[4]?.shortFilmsOnly, true);
});

it('serves a valid paginated response for similar-title sliders', async () => {
  const response = await request(app)
    .get('/api/v1/search/smart/similar')
    .query({
      id: 12,
      mediaType: 'movie',
      page: 1,
      yearFrom: 2000,
      minRating: 7,
    })
    .expect(200);
  assert.equal(response.body.totalPages, 1);
  assert.deepEqual(response.body.results, []);
  assert.equal(similar.mock.calls[0].arguments[0], 'movie');
  assert.equal(similar.mock.calls[0].arguments[1], '12');
  assert.equal(similar.mock.calls[0].arguments[2]?.yearFrom, 2000);
  assert.equal(similar.mock.calls[0].arguments[2]?.minRating, 7);
  assert.ok((similar.mock.calls[0].arguments[4]?.deadline ?? 0) > 0);
});

it('keeps the retryable response when no similar-title evidence is ready', async () => {
  similar.mock.mockImplementationOnce(async () => {
    throw new SimilarTitlesTimeout('Similar-title evidence took too long');
  });
  const response = await request(app)
    .get('/api/v1/search/smart/similar')
    .query({ id: 12, mediaType: 'tv', preview: true })
    .expect(503);
  assert.equal(response.headers['retry-after'], '1');
  assert.equal(response.headers['cache-control'], 'no-store');
});

it('reports readiness after the index opens during a search', async () => {
  status.mock.mockImplementationOnce(() => ({
    enabled: true,
    phase: 'ready' as const,
    indexing: false,
    count: 0,
    cursor: undefined,
    error: undefined,
    nextRefreshAt: undefined,
    downloadBytes: 0,
    downloadTotal: 1,
  }));
  const response = await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'a mystery' })
    .expect(200);
  assert.equal(response.body.ready, true);
  assert.equal(response.body.results[0].title, 'Example');
});

it('ends stalled search and similar-title requests with a retryable response', async () => {
  search.mock.mockImplementationOnce(async () => new Promise<never>(() => {}));
  // Similarity finishes, but the per-user card lookup never returns.
  related.mock.mockImplementationOnce(async () => new Promise<never>(() => {}));
  similar.mock.mockImplementationOnce(async () => searchResult.matches);
  const [results, titles] = await Promise.all([
    request(app)
      .get('/api/v1/search/smart')
      .query({ query: 'a mystery' })
      .expect(503),
    request(app)
      .get('/api/v1/search/smart/similar')
      .query({ id: 12, mediaType: 'movie' })
      .expect(503),
  ]);
  for (const response of [results, titles]) {
    assert.equal(response.headers['retry-after'], '1');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.match(response.body.message, /took too long/);
  }
  const call = search.mock.calls.findLast(
    ({ arguments: [query] }) => query === 'a mystery'
  );
  assert.equal(call?.arguments[3]?.aborted, true);
});

it('reports an unavailable required reranker instead of returning fallback titles', async (t) => {
  const { SmartRankingUnavailable } =
    await import('../lib/smartSearch/gemmaSearch');
  t.mock.method(smartSearch, 'searchNeedsWarmup', () => false);
  search.mock.mockImplementationOnce(async () => {
    throw new SmartRankingUnavailable('Gemma reranking failed');
  });
  const result = await request(app)
    .get('/api/v1/search/smart')
    .query({ query: 'quiet animated film about friendship' })
    .expect(503);
  assert.equal(result.headers['retry-after'], '1');
  assert.equal(result.body.results, undefined);
});
