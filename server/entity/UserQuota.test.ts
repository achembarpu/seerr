import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import { setupTestDb } from '@server/test/db';

setupTestDb();

describe('User request quotas', () => {
  it('counts eligible movies and TV seasons within the configured window', async () => {
    const userRepo = getRepository(User);
    const user = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const other = await userRepo.findOneOrFail({
      where: { email: 'admin@seerr.dev' },
    });
    user.movieQuotaLimit = 3;
    user.movieQuotaDays = 30;
    user.tvQuotaLimit = 5;
    user.tvQuotaDays = 30;
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const scenarios = [
      { type: MediaType.TV, seasons: 2, status: MediaRequestStatus.PENDING },
      {
        type: MediaType.TV,
        seasons: 3,
        status: MediaRequestStatus.APPROVED,
        is4k: true,
      },
      { type: MediaType.TV, seasons: 1, status: MediaRequestStatus.DECLINED },
      {
        type: MediaType.TV,
        seasons: 3,
        status: MediaRequestStatus.PENDING,
        ignoreQuota: true,
      },
      {
        type: MediaType.TV,
        seasons: 2,
        status: MediaRequestStatus.PENDING,
        createdAt: old,
      },
      {
        type: MediaType.TV,
        seasons: 2,
        status: MediaRequestStatus.PENDING,
        requestedBy: other,
      },
      { type: MediaType.MOVIE, seasons: 0, status: MediaRequestStatus.PENDING },
      {
        type: MediaType.MOVIE,
        seasons: 0,
        status: MediaRequestStatus.DECLINED,
      },
      {
        type: MediaType.MOVIE,
        seasons: 0,
        status: MediaRequestStatus.PENDING,
        ignoreQuota: true,
      },
      {
        type: MediaType.MOVIE,
        seasons: 0,
        status: MediaRequestStatus.PENDING,
        createdAt: old,
      },
    ];
    const media = await getRepository(Media).save(
      scenarios.map(
        (scenario, index) =>
          new Media({
            tmdbId: 1000 + index,
            mediaType: scenario.type,
            status: MediaStatus.UNKNOWN,
            status4k: MediaStatus.UNKNOWN,
          })
      )
    );
    const requests = await getRepository(MediaRequest).save(
      scenarios.map(
        (scenario, index) =>
          new MediaRequest({
            type: scenario.type,
            media: media[index],
            requestedBy: scenario.requestedBy ?? user,
            status: scenario.status,
            is4k: scenario.is4k ?? false,
            ignoreQuota: scenario.ignoreQuota ?? false,
            createdAt: scenario.createdAt ?? new Date(),
          })
      ),
      { listeners: false }
    );
    await getRepository(SeasonRequest).save(
      scenarios.flatMap((scenario, index) =>
        Array.from(
          { length: scenario.seasons },
          (_, seasonNumber) =>
            new SeasonRequest({
              request: requests[index],
              seasonNumber: seasonNumber + 1,
              status:
                seasonNumber === 0
                  ? MediaRequestStatus.DECLINED
                  : MediaRequestStatus.PENDING,
            })
        )
      )
    );

    const quota = await user.getQuota();
    assert.deepEqual(quota.movie, {
      days: 30,
      limit: 3,
      used: 1,
      remaining: 2,
      restricted: false,
    });
    assert.deepEqual(quota.tv, {
      days: 30,
      limit: 5,
      used: 5,
      remaining: 0,
      restricted: true,
    });

    user.movieQuotaDays = 0;
    user.tvQuotaDays = 0;
    const allTime = await user.getQuota();
    assert.equal(allTime.movie.used, 2);
    assert.equal(allTime.tv.used, 7);

    user.movieQuotaLimit = 0;
    user.tvQuotaLimit = 0;
    const unlimited = await user.getQuota();
    assert.deepEqual(unlimited.movie, {
      days: 0,
      limit: 0,
      used: 0,
      remaining: undefined,
      restricted: false,
    });
    assert.deepEqual(unlimited.tv, {
      days: 0,
      limit: 0,
      used: 0,
      remaining: undefined,
      restricted: false,
    });
  });
});
