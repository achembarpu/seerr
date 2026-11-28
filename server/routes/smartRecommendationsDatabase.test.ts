import assert from 'node:assert/strict';
import { after, it, mock } from 'node:test';

import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import Season from '@server/entity/Season';
import { User } from '@server/entity/User';
import smartSearch from '@server/lib/smartSearch/service';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import request from 'supertest';
import searchRoutes from './search';

setupTestDb();

const app = express();
app.use((req, _res, next) => {
  req.user = { id: 1 } as typeof req.user;
  next();
});
app.use('/search', searchRoutes);
const recommendations = mock.method(
  smartSearch,
  'recommendations',
  async () => []
);
after(() => recommendations.mock.restore());

it('uses only the current user’s latest requests, without requiring eager relations', async () => {
  const owner = await getRepository(User).findOneByOrFail({ id: 1 });
  const other = await getRepository(User).findOneByOrFail({ id: 2 });
  for (const [id, user, date] of [
    [11, owner, '2020-01-01'],
    [12, owner, '2021-01-01'],
    [13, other, '2022-01-01'],
  ] as const) {
    const media = await getRepository(Media).save(
      new Media({
        tmdbId: id,
        mediaType: MediaType.TV,
        status: MediaStatus.UNKNOWN,
      }),
      { listeners: false }
    );
    await getRepository(Season).save(
      new Season({ media: Promise.resolve(media), seasonNumber: 1 }),
      { listeners: false }
    );
    await getRepository(MediaRequest).save(
      new MediaRequest({
        type: MediaType.TV,
        media,
        requestedBy: user,
        status: MediaRequestStatus.PENDING,
        createdAt: new Date(date),
      }),
      { listeners: false }
    );
  }
  recommendations.mock.resetCalls();
  await request(app).get('/search/smart/recommendations').expect(200);
  assert.deepStrictEqual(recommendations.mock.calls[0].arguments[0], [
    { type: 'tv', id: '12' },
    { type: 'tv', id: '11' },
  ]);
});

it('uses available library titles when there are no requests', async () => {
  await getRepository(Media).save(
    new Media({
      tmdbId: 21,
      mediaType: MediaType.MOVIE,
      status: MediaStatus.AVAILABLE,
    }),
    { listeners: false }
  );
  recommendations.mock.resetCalls();
  await request(app).get('/search/smart/recommendations').expect(200);
  assert.deepStrictEqual(recommendations.mock.calls[0].arguments[0], [
    { type: 'movie', id: '21' },
  ]);
});
