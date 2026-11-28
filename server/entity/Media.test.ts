import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { IssueType } from '@server/constants/issue';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import dataSource, { getRepository } from '@server/datasource';
import Issue from '@server/entity/Issue';
import IssueComment from '@server/entity/IssueComment';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import Season from '@server/entity/Season';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import { Watchlist } from '@server/entity/Watchlist';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';

setupTestDb();

describe('Media.getRelatedMedia', () => {
  it('does not query the library for person or collection results', async () => {
    const query = mock.method(getRepository(Media), 'createQueryBuilder');
    try {
      const result = await Media.getRelatedMedia(undefined, [
        { tmdbId: 1, mediaType: 'person' },
        { tmdbId: 2, mediaType: 'collection' },
      ]);
      assert.deepStrictEqual(result, []);
      assert.strictEqual(query.mock.callCount(), 0);
    } finally {
      query.mock.restore();
    }
  });

  it('preserves title identity, watchlist ownership, and active request status', async () => {
    const user = await getRepository(User).findOneByOrFail({ id: 1 });
    const other = await getRepository(User).findOneByOrFail({ id: 2 });
    const [movie, tv, personCollision] = await getRepository(Media).save(
      [
        new Media({ tmdbId: 42, mediaType: MediaType.MOVIE }),
        new Media({ tmdbId: 42, mediaType: MediaType.TV }),
        new Media({ tmdbId: 99, mediaType: MediaType.MOVIE }),
      ],
      { listeners: false }
    );
    await getRepository(Watchlist).save(
      [
        new Watchlist({
          media: movie,
          tmdbId: 42,
          mediaType: MediaType.MOVIE,
          requestedBy: user,
        }),
        new Watchlist({
          media: movie,
          tmdbId: 42,
          mediaType: MediaType.MOVIE,
          requestedBy: other,
        }),
      ],
      { listeners: false }
    );
    await getRepository(MediaRequest).save(
      new MediaRequest({
        media: movie,
        requestedBy: user,
        type: MediaType.MOVIE,
        status: MediaRequestStatus.PENDING,
      }),
      { listeners: false }
    );
    const settings = getSettings();
    const previous = settings.main.hideRequested;
    settings.main.hideRequested = true;
    try {
      const result = await Media.getRelatedMedia(
        user,
        [
          { tmdbId: 42, mediaType: 'movie' },
          { tmdbId: 99, mediaType: 'person' },
        ],
        { includeActiveRequest: true }
      );
      assert.deepStrictEqual(
        result.map((item) => item.id),
        [movie.id]
      );
      assert.notEqual(movie.id, tv.id);
      assert.notEqual(movie.id, personCollision.id);
      assert.strictEqual(result[0].watchlists?.length, 1);
      assert.strictEqual(result[0].watchlists?.[0].tmdbId, 42);
      assert.strictEqual(result[0].hasActiveRequest, true);
    } finally {
      settings.main.hideRequested = previous;
    }
  });

  it('marks only titles with pending or approved requests as active', async () => {
    const user = await getRepository(User).findOneByOrFail({ id: 1 });
    const media = await getRepository(Media).save(
      [1, 2, 3, 4].map(
        (tmdbId) => new Media({ tmdbId, mediaType: MediaType.MOVIE })
      ),
      { listeners: false }
    );
    await getRepository(MediaRequest).save(
      [
        { item: media[0], status: MediaRequestStatus.PENDING },
        { item: media[0], status: MediaRequestStatus.APPROVED },
        { item: media[1], status: MediaRequestStatus.APPROVED },
        { item: media[2], status: MediaRequestStatus.COMPLETED },
        { item: media[2], status: MediaRequestStatus.DECLINED },
      ].map(
        ({ item, status }) =>
          new MediaRequest({
            media: item,
            requestedBy: user,
            type: MediaType.MOVIE,
            status,
          })
      ),
      { listeners: false }
    );
    const settings = getSettings();
    const previous = settings.main.hideRequested;
    settings.main.hideRequested = true;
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
      const related = await Media.getRelatedMedia(
        user,
        media.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType })),
        { includeActiveRequest: true }
      );
      assert.deepStrictEqual(
        related
          .sort((a, b) => a.tmdbId - b.tmdbId)
          .map(({ hasActiveRequest }) => hasActiveRequest),
        [true, true, false, false]
      );
      assert.strictEqual(queries.length, 1);

      queries.length = 0;
      const withoutRequestedCheck = await Media.getRelatedMedia(
        user,
        media.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType }))
      );
      assert.ok(
        withoutRequestedCheck.every(
          (item) => item.hasActiveRequest === undefined
        )
      );
      assert.strictEqual(queries.length, 1);

      settings.main.hideRequested = false;
      queries.length = 0;
      const withoutActive = await Media.getRelatedMedia(
        user,
        media.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType })),
        { includeActiveRequest: true }
      );
      assert.ok(
        withoutActive.every((item) => item.hasActiveRequest === undefined)
      );
      assert.strictEqual(queries.length, 1);
    } finally {
      queryMock.mock.restore();
      settings.main.hideRequested = previous;
    }
  });
});

describe('Media.getMedia', () => {
  it('loads one matching title and its seasons in one media query', async () => {
    const repo = getRepository(Media);
    const [first, duplicate] = await repo.save(
      [
        new Media({ mediaType: MediaType.TV, tmdbId: 23456 }),
        new Media({ mediaType: MediaType.TV, tmdbId: 23456 }),
        new Media({ mediaType: MediaType.MOVIE, tmdbId: 23456 }),
      ],
      { listeners: false }
    );
    await getRepository(Season).save(
      [
        new Season({ media: Promise.resolve(first), seasonNumber: 1 }),
        new Season({ media: Promise.resolve(first), seasonNumber: 2 }),
        new Season({ media: Promise.resolve(duplicate), seasonNumber: 9 }),
      ],
      { listeners: false }
    );
    const expected = await repo.findOneOrFail({
      where: { tmdbId: 23456, mediaType: MediaType.TV },
      relations: { seasons: true },
      loadEagerRelations: false,
    });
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
      const result = await Media.getMedia(23456, MediaType.TV);
      assert.equal(result?.id, expected.id);
      assert.deepEqual(
        result?.seasons.map((season) => season.seasonNumber).sort(),
        expected.seasons.map((season) => season.seasonNumber).sort()
      );
      assert.equal(queries.length, 2); // media and requests
    } finally {
      queryMock.mock.restore();
    }
  });

  it('only queries issues when the viewer can see them', async () => {
    const owner = await getRepository(User).findOneByOrFail({ id: 1 });
    const viewer = await getRepository(User).findOneByOrFail({ id: 2 });
    viewer.permissions = Permission.REQUEST;
    const media = await getRepository(Media).save(
      new Media({ mediaType: MediaType.MOVIE, tmdbId: 6789 }),
      { listeners: false }
    );
    await getRepository(Issue).save(
      new Issue({ media, createdBy: owner, issueType: IssueType.VIDEO }),
      { listeners: false }
    );
    const query = mock.method(getRepository(Issue), 'createQueryBuilder');
    try {
      const restricted = await Media.getMedia(
        media.tmdbId,
        MediaType.MOVIE,
        viewer
      );
      assert.deepStrictEqual(restricted?.issues, []);
      assert.strictEqual(query.mock.callCount(), 0);

      viewer.permissions |= Permission.VIEW_ISSUES;
      const permitted = await Media.getMedia(
        media.tmdbId,
        MediaType.MOVIE,
        viewer
      );
      assert.strictEqual(permitted?.issues.length, 1);
      assert.strictEqual(query.mock.callCount(), 1);
    } finally {
      query.mock.restore();
    }
  });

  it('loads title seasons, requests and issues without loading issue comments', async () => {
    const user = await getRepository(User).findOneByOrFail({ id: 1 });
    const media = await getRepository(Media).save(
      new Media({
        mediaType: MediaType.TV,
        tmdbId: 345678,
        status: MediaStatus.AVAILABLE,
      }),
      { listeners: false }
    );
    for (const seasonNumber of [1, 2]) {
      await getRepository(Season).save(
        new Season({ media: Promise.resolve(media), seasonNumber }),
        { listeners: false }
      );
      const request = await getRepository(MediaRequest).save(
        new MediaRequest({
          type: MediaType.TV,
          media,
          requestedBy: user,
          modifiedBy: user,
          status: MediaRequestStatus.APPROVED,
        }),
        { listeners: false }
      );
      await getRepository(SeasonRequest).save(
        new SeasonRequest({ request, seasonNumber }),
        { listeners: false }
      );
      const issue = await getRepository(Issue).save(
        new Issue({ media, createdBy: user, issueType: IssueType.VIDEO }),
        { listeners: false }
      );
      await getRepository(IssueComment).save(
        new IssueComment({ issue, user, message: 'Private issue comment' }),
        { listeners: false }
      );
    }

    const result = await Media.getMedia(media.tmdbId, MediaType.TV, user);
    assert.ok(result);
    assert.deepStrictEqual(
      result.seasons.map((season) => season.seasonNumber).sort(),
      [1, 2]
    );
    assert.deepStrictEqual(
      result.requests.map((request) => request.seasons[0].seasonNumber).sort(),
      [1, 2]
    );
    for (const request of result.requests) {
      assert.strictEqual(request.requestedBy.id, user.id);
      assert.strictEqual(request.modifiedBy?.id, user.id);
      assert.strictEqual(request.media.id, media.id);
      assert.strictEqual(request.seasonCount, 1);
    }
    assert.strictEqual(result.issues.length, 2);
    for (const issue of result.issues) {
      assert.strictEqual(issue.createdBy.id, user.id);
      assert.strictEqual(issue.media.id, media.id);
      assert.strictEqual(issue.comments, undefined);
    }
    assert.ok(
      !JSON.stringify(result.filter(user)).includes('Private issue comment')
    );
  });

  it('returns undefined for an unknown title', async () => {
    assert.strictEqual(await Media.getMedia(123, MediaType.MOVIE), undefined);
  });
});
