import { MediaStatus } from '@server/constants/media';
import * as datasource from '@server/datasource';
import Media from '@server/entity/Media';
import MediaRequest from '@server/entity/MediaRequest';
import plexWatchHistory from '@server/lib/plexWatchHistory';
import smartSearch from '@server/lib/smartSearch/service';
import type { SmartMatch } from '@server/lib/smartSearch/store';
import express from 'express';
import assert from 'node:assert/strict';
import { after, it, mock } from 'node:test';
import request from 'supertest';
import { In } from 'typeorm';
import searchRoutes from './search';

const app = express();
app.use((req, _res, next) => {
  req.user = { id: 42 } as typeof req.user;
  req.locale = 'fr';
  next();
});
app.use('/search', searchRoutes);
let options: unknown;
let libraryOptions: unknown;
let requestRows: unknown[] = [];
let libraryRows: unknown[] = [];
const repository = mock.method(datasource, 'getRepository', ((
  entity: unknown
) => ({
  find: async (value: unknown) => {
    if (entity === MediaRequest) {
      options = value;
      return requestRows;
    }
    libraryOptions = value;
    return libraryRows;
  },
})) as unknown as typeof datasource.getRepository);
const recommendations = mock.method(
  smartSearch,
  'recommendations',
  async () => []
);
const related = mock.method(Media, 'getRelatedMedia', async () => []);
after(() => {
  repository.mock.restore();
  recommendations.mock.restore();
  related.mock.restore();
});
it('only uses the current user’s request history for recommendations', async () => {
  requestRows = [{ media: { mediaType: 'movie', tmdbId: 15 } }];
  libraryRows = [];
  await request(app).get('/search/smart/recommendations').expect(200);
  assert.deepEqual(options, {
    where: { requestedBy: { id: 42 } },
    order: { createdAt: 'DESC', id: 'DESC' },
    take: 24,
  });
  assert.deepEqual(recommendations.mock.calls[0].arguments[0], [
    { type: 'movie', id: '15' },
  ]);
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
    order: { mediaAddedAt: 'DESC', id: 'DESC' },
    take: 24,
  });
  assert.deepEqual(recommendations.mock.calls.at(-1)?.arguments[0], [
    { type: 'movie', id: '25' },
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
      { type: 'tv', id: '31' },
    ]);
    assert.deepEqual(recommendations.mock.calls.at(-1)?.arguments[3], {
      localOnly: true,
    });
  } finally {
    history.mock.restore();
    recommendations.mock.mockImplementation(async () => []);
  }
});
