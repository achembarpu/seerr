import { MediaStatus, MediaType } from '@server/constants/media';
import dataSource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import Season from '@server/entity/Season';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import request from 'supertest';
import { In, IsNull, Not, type FindManyOptions } from 'typeorm';
import mediaRoutes from './media';

setupTestDb();

describe('media list pagination', () => {
  it('preserves paginated media and seasons with a bounded query count', async () => {
    const repository = getRepository(Media);
    const media = await repository.save(
      [
        MediaStatus.AVAILABLE,
        MediaStatus.PARTIALLY_AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.PENDING,
      ].map(
        (status, index) =>
          new Media({
            tmdbId: 100 + index,
            mediaType: MediaType.TV,
            status,
            mediaAddedAt: new Date(`2024-01-0${index + 1}T00:00:00Z`),
          })
      ),
      { listeners: false }
    );
    await getRepository(Season).save(
      media.flatMap((item) =>
        [1, 2].map(
          (seasonNumber) =>
            new Season({ media: Promise.resolve(item), seasonNumber })
        )
      ),
      { listeners: false }
    );
    const scenarios: { query: string; options: FindManyOptions<Media> }[] = [
      { query: '', options: { order: { id: 'DESC' }, take: 20, skip: 0 } },
      {
        query: 'filter=allavailable&take=1&skip=1&sort=mediaAdded',
        options: {
          where: {
            status: In([
              MediaStatus.AVAILABLE,
              MediaStatus.PARTIALLY_AVAILABLE,
            ]),
            mediaAddedAt: Not(IsNull()),
          },
          order: { mediaAddedAt: 'DESC' },
          skip: 1,
          take: 1,
        },
      },
      {
        query: 'filter=partial&sort=modified&take=2',
        options: {
          where: { status: MediaStatus.PARTIALLY_AVAILABLE },
          order: { updatedAt: 'DESC' },
          take: 2,
          skip: 0,
        },
      },
      {
        query: 'sort=modified&take=2&skip=1',
        options: { order: { updatedAt: 'DESC' }, take: 2, skip: 1 },
      },
      {
        query: 'filter=available&take=1&skip=20',
        options: {
          where: { status: MediaStatus.AVAILABLE },
          order: { id: 'DESC' },
          take: 1,
          skip: 20,
        },
      },
      {
        query: 'filter=processing',
        options: {
          where: { status: MediaStatus.PROCESSING },
          order: { id: 'DESC' },
          take: 20,
          skip: 0,
        },
      },
    ];
    const expectedPages = await Promise.all(
      scenarios.map(({ options }) => repository.findAndCount(options))
    );

    const runner = dataSource.createQueryRunner();
    const originalQuery = runner.query.bind(runner);
    const queries: string[] = [];
    const queryMock = mock.method(
      runner,
      'query',
      async (...args: Parameters<typeof runner.query>) => {
        queries.push(args[0]);
        return originalQuery(...args);
      }
    );
    try {
      const app = express();
      app.use('/media', mediaRoutes);
      for (const [index, { query, options }] of scenarios.entries()) {
        queries.length = 0;
        const res = await request(app).get(`/media?${query}`);
        const [expected, count] = expectedPages[index];
        const pageSize = options.take!;
        assert.equal(res.status, 200, res.text);
        assert.deepEqual(
          res.body.results,
          JSON.parse(JSON.stringify(expected)),
          query
        );
        assert.equal(res.body.pageInfo.results, count, query);
        assert.equal(
          res.body.pageInfo.pages,
          Math.ceil(count / pageSize),
          query
        );
        assert.equal(
          res.body.pageInfo.page,
          Math.ceil(options.skip! / pageSize) + 1,
          query
        );
        assert.equal(queries.length, 2, query);
      }
    } finally {
      queryMock.mock.restore();
    }
  });
});
