import { MediaStatus } from '@server/constants/media';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSeasonLookups } from './seasonLookups';

test('finds the latest request independently for each season and quality', () => {
  const requests = [
    {
      id: 1,
      is4k: false,
      createdAt: '2023-01-01',
      seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }],
    },
    {
      id: 2,
      is4k: true,
      createdAt: '2025-01-01',
      seasons: [{ seasonNumber: 1 }],
    },
    {
      id: 3,
      is4k: false,
      createdAt: '2024-01-01',
      seasons: [{ seasonNumber: 1 }],
    },
    {
      id: 4,
      is4k: false,
      createdAt: '2024-01-01',
      seasons: [{ seasonNumber: 1 }],
    },
  ];
  const result = buildSeasonLookups([], requests);
  assert.equal(result.standardRequests.get(1)?.request.id, 3);
  assert.equal(result.standardRequests.get(2)?.request.id, 1);
  assert.equal(result.fourKRequests.get(1)?.request.id, 2);
  assert.equal(result.fourKRequests.has(2), false);
});

test('finds the first known season status for each quality', () => {
  const seasons = [
    {
      seasonNumber: 1,
      status: MediaStatus.UNKNOWN,
      status4k: MediaStatus.AVAILABLE,
    },
    {
      seasonNumber: 1,
      status: MediaStatus.PROCESSING,
      status4k: MediaStatus.UNKNOWN,
    },
    {
      seasonNumber: 1,
      status: MediaStatus.AVAILABLE,
      status4k: MediaStatus.PROCESSING,
    },
  ];
  const result = buildSeasonLookups(seasons, []);
  assert.equal(result.standardSeasons.get(1), seasons[1]);
  assert.equal(result.fourKSeasons.get(1), seasons[0]);
  assert.equal(result.standardSeasons.has(2), false);
});
