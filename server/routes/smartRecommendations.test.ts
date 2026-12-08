import { MediaStatus } from '@server/constants/media';
import * as datasource from '@server/datasource';
import Media from '@server/entity/Media';
import MediaRequest from '@server/entity/MediaRequest';
import { RecommendationFeedback } from '@server/entity/RecommendationFeedback';
import { Watchlist } from '@server/entity/Watchlist';
import plexWatchHistory from '@server/lib/plexWatchHistory';
import smartSearch from '@server/lib/smartSearch/service';
import type { SmartMatch } from '@server/lib/smartSearch/store';
import express from 'express';
import assert from 'node:assert/strict';
import { after, it, mock } from 'node:test';
import request from 'supertest';
import { In, type FindManyOptions } from 'typeorm';
import movieRoutes from './movie';
import searchRoutes from './search';
import tvRoutes from './tv';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { id: 42 } as typeof req.user;
  req.locale = 'fr';
  next();
});
app.use('/search', searchRoutes);
app.use('/movie', movieRoutes);
app.use('/tv', tvRoutes);
let options: unknown;
let libraryOptions: unknown;
let requestRows: unknown[] = [];
let libraryRows: unknown[] = [];
let watchlistRows: unknown[] = [];
let watchlistQuery: unknown;
let feedbackRows: unknown[] = [];
let feedbackQuery: unknown;
let feedbackWrite: unknown;
let feedbackDelete: unknown;
const repository = mock.method(datasource, 'getRepository', ((
  entity: unknown
) => ({
  find: async (value: unknown) => {
    if (entity === MediaRequest) {
      options = value;
      return requestRows;
    }
    if (entity === RecommendationFeedback) {
      feedbackQuery = value;
      return feedbackRows;
    }
    if (entity === Watchlist) {
      watchlistQuery = value;
      return watchlistRows;
    }
    libraryOptions = value;
    return libraryRows;
  },
  upsert: async (value: unknown) => {
    feedbackWrite = value;
  },
  delete: async (value: unknown) => {
    feedbackDelete = value;
  },
})) as unknown as typeof datasource.getRepository);
const recommendations = mock.method(
  smartSearch,
  'recommendations',
  async () => []
);
const catalog = mock.method(smartSearch, 'catalogDiscovery', async () => []);
const related = mock.method(Media, 'getRelatedMedia', async () => []);
after(() => {
  repository.mock.restore();
  recommendations.mock.restore();
  related.mock.restore();
  catalog.mock.restore();
});
it('only uses the current user’s request history for recommendations', async () => {
  requestRows = [{ media: { mediaType: 'movie', tmdbId: 15 } }];
  libraryRows = [];
  await request(app).get('/search/smart/recommendations').expect(200);
  assert.deepEqual(options, {
    where: { requestedBy: { id: 42 } },
    select: {
      id: true,
      createdAt: true,
      media: { id: true, tmdbId: true, mediaType: true },
    },
    relations: { media: true },
    loadEagerRelations: false,
    order: { createdAt: 'DESC', id: 'DESC' },
    take: 24,
  });
  assert.deepEqual(recommendations.mock.calls[0].arguments[0], [
    { type: 'movie', id: '15', basis: 'requests' },
  ]);
});

it('ends a stalled recommendation profile request before starting ranking', async () => {
  const titles = mock.method(
    plexWatchHistory,
    'titles',
    async () => new Promise<never>(() => {})
  );
  const calls = recommendations.mock.callCount();
  try {
    await request(app)
      .get('/search/smart/recommendations')
      .expect('Retry-After', '1')
      .expect(503);
    assert.equal(titles.mock.callCount(), 1);
    assert.equal(recommendations.mock.callCount(), calls);
  } finally {
    titles.mock.restore();
  }
});

it('keeps the newest request or watchlist activity for the same title', async () => {
  libraryRows = [];
  try {
    for (const [requestDate, savedDate] of [
      ['2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
      ['2026-01-01T00:00:00Z', '2025-01-01T00:00:00Z'],
    ]) {
      requestRows = [
        {
          media: { mediaType: 'movie', tmdbId: 15 },
          createdAt: new Date(requestDate),
        },
      ];
      watchlistRows = [
        { mediaType: 'movie', tmdbId: 15, createdAt: new Date(savedDate) },
      ];
      const start = recommendations.mock.calls.length;
      await request(app).get('/search/smart/recommendations').expect(200);
      const first = recommendations.mock.calls[start].arguments[0];
      assert.deepEqual(first, [
        {
          type: 'movie',
          id: '15',
          basis: 'requests',
          recordedAt: Date.parse('2026-01-01T00:00:00Z') / 1000,
        },
      ]);
    }
  } finally {
    requestRows = [];
    watchlistRows = [];
  }
});

it('uses the shared library and user locale when there is no request history', async () => {
  requestRows = [];
  libraryRows = [{ mediaType: 'movie', tmdbId: 25 }];
  const response = await request(app)
    .get('/search/smart/recommendations')
    .expect(200);
  assert.equal(response.body.basis, 'none');
  const available = In([
    MediaStatus.AVAILABLE,
    MediaStatus.PARTIALLY_AVAILABLE,
  ]);
  assert.deepEqual(libraryOptions, {
    select: { mediaType: true, tmdbId: true },
    where: [{ status: available }, { status4k: available }],
    loadEagerRelations: false,
    order: { mediaAddedAt: 'DESC', id: 'DESC' },
    take: 24,
  });
  assert.deepEqual(recommendations.mock.calls.at(-1)?.arguments[0], [
    { type: 'movie', id: '25', basis: 'library' },
  ]);
  assert.equal(recommendations.mock.calls.at(-1)?.arguments[2], 'fr');
});

it('uses opted-in Plex history first and keeps its recommendation query local', async () => {
  const history = mock.method(plexWatchHistory, 'titles', async () => [
    { type: 'tv' as const, id: '31', viewedAt: 100 },
  ]);
  recommendations.mock.mockImplementation(
    async (): Promise<SmartMatch[]> => [
      {
        score: 0.8,
        seedTitle: 'Recently watched',
        methods: ['semantic'],
        document: {
          source: 'tmdb',
          sourceId: '32',
          mediaType: 'tv' as const,
          title: 'Related series',
          overview: '',
          originalLanguage: 'en',
          year: null,
          genreIds: [],
          voteAverage: 0,
          voteCount: 0,
          popularity: 0,
          card: { id: 32, mediaType: 'tv' },
        },
      },
    ]
  );
  try {
    const response = await request(app)
      .get('/search/smart/recommendations')
      .expect(200);
    assert.equal(response.body.basis, 'history');
    assert.equal(response.body.results[0].matchExplanation.basis, 'history');
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.deepEqual(recommendations.mock.calls.at(-1)?.arguments[0], [
      { type: 'tv', id: '31', basis: 'history', viewedAt: 100 },
    ]);
    const received = recommendations.mock.calls.at(-1)?.arguments[3];
    const { deadline, ...depth } = received ?? {};
    assert.ok(typeof deadline === 'number' && deadline > performance.now());
    assert.deepEqual(depth, {
      limit: 31,
      localOnly: true,
      dismissed: [],
      exclude: [],
    });
  } finally {
    history.mock.restore();
    recommendations.mock.mockImplementation(async () => []);
  }
});

it('writes and clears recommendation feedback for the authenticated user only', async () => {
  const url = '/search/smart/recommendations/feedback';
  await request(app)
    .put(url)
    .send({ mediaType: 'person', id: 1, feedback: 'more' })
    .expect(400);
  await request(app)
    .put(url)
    .send({ mediaType: 'tv', id: 15, feedback: 'more', userId: 666 })
    .expect(204);
  assert.equal((feedbackWrite as { userId: number }).userId, 42);
  await request(app)
    .put(url)
    .send({ mediaType: 'tv', id: 15, feedback: null })
    .expect(204);
  assert.deepEqual(feedbackDelete, { userId: 42, mediaType: 'tv', tmdbId: 15 });
});

it('uses positive feedback privately and excludes dismissed titles from fallback ranking', async () => {
  feedbackRows = [
    { mediaType: 'tv', tmdbId: 15, preference: 'more' },
    { mediaType: 'movie', tmdbId: 15, preference: 'less' },
  ];
  libraryRows = [{ mediaType: 'movie', tmdbId: 25 }];
  const previous = recommendations.mock.calls.length;
  try {
    await request(app).get('/search/smart/recommendations').expect(200);
    assert.deepEqual((feedbackQuery as { where: object }).where, {
      userId: 42,
    });
    const calls = recommendations.mock.calls.slice(previous);
    assert.deepEqual(calls[0].arguments[0], [
      { type: 'tv', id: '15', basis: 'feedback' },
    ]);
    const received = calls.at(-1)?.arguments[3];
    const { deadline, ...depth } = received ?? {};
    assert.ok(typeof deadline === 'number' && deadline > performance.now());
    assert.deepEqual(depth, {
      limit: 31,
      localOnly: true,
      dismissed: [{ type: 'movie', id: '15' }],
      exclude: [{ type: 'tv', id: '15' }],
    });
  } finally {
    feedbackRows = [];
    libraryRows = [];
  }
});

it('slices the shared personalized list into ordered, disjoint browse pages', async () => {
  const requestedTitle = { media: { mediaType: 'movie', tmdbId: 91 } };
  requestRows = [requestedTitle, requestedTitle];
  const history = mock.method(plexWatchHistory, 'titles', async () => [
    { type: 'tv' as const, id: '30', viewedAt: 100 },
  ]);
  recommendations.mock.mockImplementation(async () =>
    Array.from(
      { length: 63 },
      (_, i): SmartMatch => ({
        score: 1,
        seedBasis: 'history',
        seedTitle: 'Watched',
        methods: ['semantic'],
        document: {
          source: 'tmdb',
          sourceId: String(i + 101),
          mediaType: 'tv',
          title: 'Pick',
          overview: 'A synopsis.',
          originalLanguage: 'en',
          year: 2025,
          genreIds: [],
          voteAverage: 7,
          voteCount: 99,
          popularity: 1,
          card: { id: i + 101, mediaType: 'tv' },
        },
      })
    )
  );
  try {
    const responses = [];
    for (const page of [1, 2, 3, 4]) {
      const { body } = await request(app)
        .get(`/search/smart/recommendations?page=${page}`)
        .expect(200);
      assert.equal(body.page, page);
      assert.equal(body.totalPages, 3);
      assert.equal(body.totalResults, 63);
      responses.push(body.results);
    }
    assert.deepEqual(
      responses.map((page) => page.length),
      [30, 30, 3, 0]
    );
    assert.deepEqual(
      responses.flat().map(({ id }) => id),
      Array.from({ length: 63 }, (_, index) => index + 101)
    );
    assert.equal(responses[2][0].matchExplanation.basis, 'history');
    const received = recommendations.mock.calls.at(-1)?.arguments[3];
    const { deadline, ...depth } = received ?? {};
    assert.ok(typeof deadline === 'number' && deadline > performance.now());
    assert.deepEqual(depth, {
      limit: 90,
      localOnly: true,
      dismissed: [],
      exclude: [],
      supplemental: [{ type: 'movie', id: '91', basis: 'requests' }],
    });
  } finally {
    requestRows = [];
    history.mock.restore();
    recommendations.mock.mockImplementation(async () => []);
  }
});

it('only ranks a preview or enough to fill the requested More Like This page', async () => {
  const similar = mock.method(
    smartSearch,
    'similar',
    async (
      ...args: Parameters<typeof smartSearch.similar>
    ): Promise<SmartMatch[]> =>
      Array.from({ length: args[4]?.limit ?? 0 }, (_, i) => ({
        score: 1,
        seedTitle: 'Original',
        methods: ['semantic'],
        document: {
          source: 'tmdb',
          sourceId: String(i + 1),
          mediaType: 'movie',
          title: 'Pick',
          overview: 'Story',
          originalLanguage: 'ja',
          year: null,
          genreIds: [],
          voteAverage: 7,
          voteCount: 100,
          popularity: 0,
          card: { id: i + 1, mediaType: 'movie' },
        },
      }))
  );
  try {
    const url = '/search/smart/similar?mediaType=movie&id=99';
    const { body: preview } = await request(app)
      .get(url + '&preview=true')
      .expect(200);
    assert.equal(preview.results.length, 12);
    assert.equal(preview.totalPages, 1);
    assert.deepEqual(similar.mock.calls.at(-1)?.arguments[4], {
      limit: 12,
    });
    const { body: first } = await request(app).get(url).expect(200);
    assert.equal(first.results.length, 30);
    assert.equal(first.totalPages, 2);
    assert.deepEqual(similar.mock.calls.at(-1)?.arguments[4], {
      limit: 31,
    });
    const { body: second } = await request(app)
      .get(url + '&page=2')
      .expect(200);
    assert.equal(second.results[0].id, 31);
    assert.equal(second.results[0].matchExplanation.seedTitle, 'Original');
    assert.deepEqual(similar.mock.calls.at(-1)?.arguments[4], {
      limit: 61,
    });
  } finally {
    similar.mock.restore();
  }
});

it('uses saved titles only for their owner and keeps their recommendation work local', async () => {
  watchlistRows = [
    { mediaType: 'tv', tmdbId: 77 },
    {
      mediaType: 'movie',
      tmdbId: 91,
      createdAt: new Date('2025-10-07T00:00:00Z'),
    },
  ];
  requestRows = [{ media: { mediaType: 'movie', tmdbId: 91 } }];
  try {
    const previous = recommendations.mock.calls.length;
    const catalogCalls = catalog.mock.callCount();
    const { body } = await request(app)
      .get('/search/smart/recommendations?preview=true')
      .expect(200);
    assert.deepEqual((watchlistQuery as { where: object }).where, {
      requestedBy: { id: 42 },
    });
    // TypeORM wraps limited relation lookups in a DISTINCT query on SQLite.
    // Exercise the actual projection so it must include its primary key.
    await datasource.default.initialize();
    try {
      assert.deepEqual(
        await datasource.default
          .getRepository(Watchlist)
          .find(watchlistQuery as FindManyOptions<Watchlist>),
        []
      );
    } finally {
      await datasource.default.destroy();
    }
    const [call] = recommendations.mock.calls.slice(previous);
    assert.deepEqual(call.arguments[0], [
      {
        type: 'movie',
        id: '91',
        basis: 'requests',
        recordedAt: Date.parse('2025-10-07T00:00:00Z') / 1000,
      },
      { type: 'tv', id: '77', basis: 'watchlist' },
    ]);
    assert.ok(call.arguments[3]?.localOnly);
    assert.equal(catalog.mock.callCount(), catalogCalls);
    assert.deepEqual(body.results, []);
  } finally {
    watchlistRows = [];
    requestRows = [];
  }
});

it('offers catalog discovery when there is no seed for a recommendation', async () => {
  const catalogCalls = catalog.mock.callCount();
  const previous = recommendations.mock.callCount();
  await request(app)
    .get('/search/smart/recommendations?preview=true')
    .expect(200);
  assert.equal(recommendations.mock.callCount(), previous);
  assert.equal(catalog.mock.callCount(), catalogCalls + 1);
  assert.deepEqual(catalog.mock.calls.at(-1)?.arguments[2], []);
});

it('serves one ranked movie or TV list across the related title routes', async (t) => {
  t.mock.method(smartSearch, 'status', () => ({ enabled: true }));
  const ranked = t.mock.method(
    smartSearch,
    'similar',
    async (type: 'movie' | 'tv'): Promise<SmartMatch[]> =>
      Array.from({ length: 23 }, (_, index) => ({
        score: 1,
        seedTitle: 'Original',
        methods: ['semantic'],
        document: {
          source: 'tmdb',
          sourceId: String(index + 101),
          mediaType: type,
          title: 'Pick',
          overview: 'Story',
          originalLanguage: 'ja',
          year: 2020,
          genreIds: [],
          voteAverage: 8,
          voteCount: 25,
          popularity: 2,
          card: { id: index + 101, mediaType: type },
        },
      }))
  );
  for (const [type, path, mode] of [
    ['movie', 'recommendations', 'related'],
    ['tv', 'recommendations', 'related'],
    ['movie', 'similar', 'similar'],
    ['tv', 'similar', 'similar'],
  ]) {
    const first = await request(app)
      .get(`/${type}/99/${path}?page=1`)
      .expect(200);
    assert.equal(first.body.results.length, 20);
    assert.equal(first.body.totalPages, 2);
    assert.equal(ranked.mock.calls.at(-1)?.arguments[4]?.limit, 21);
    const { body } = await request(app)
      .get(`/${type}/99/${path}?page=2`)
      .expect(200);
    assert.deepEqual(
      body.results.map(({ id }: { id: number }) => id),
      [121, 122, 123]
    );
    assert.equal(body.totalPages, 2);
    assert.equal(body.totalResults, 23);
    assert.equal(body.results[0].matchExplanation.seedTitle, 'Original');
    assert.deepEqual(ranked.mock.calls.at(-1)?.arguments, [
      type,
      '99',
      {},
      'fr',
      { mode, indexedOnly: true, limit: 41 },
    ]);
    const end = await request(app)
      .get(`/${type}/99/${path}?page=3`)
      .expect(200);
    assert.deepEqual(end.body.results, []);
  }
});

it('carries the time of explicit feedback into the local recommendation profile', async () => {
  feedbackRows = [
    {
      mediaType: 'tv',
      tmdbId: 15,
      preference: 'more',
      updated: '2025-10-07T00:00:00.000Z',
    },
  ];
  try {
    const previous = recommendations.mock.calls.length;
    await request(app).get('/search/smart/recommendations').expect(200);
    assert.deepEqual(recommendations.mock.calls[previous].arguments[0], [
      {
        type: 'tv',
        id: '15',
        basis: 'feedback',
        recordedAt: Date.parse('2025-10-07T00:00:00.000Z') / 1000,
      },
    ]);
    assert.equal(
      (feedbackQuery as { select: { updated: boolean } }).select.updated,
      true
    );
  } finally {
    feedbackRows = [];
  }
});
