import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  externalRatingEvidence,
  hydrateCatalogRatings,
  publishRatingSnapshot,
  ratingSnapshotVersion,
  type CatalogRating,
} from './ratingSnapshot';
import type { SmartDocument } from './types';

const rating: CatalogRating = {
  imdbId: 'tt123',
  imdbRating: 8,
  imdbVotes: 5000,
  tomatoScore: 90,
  tomatoReviews: 50,
  tomatoDate: '2025-01-03',
};

it('joins ratings by media type and TMDB ID and retains the snapshot if publication fails', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'seerr-ratings-'));
  const filename = path.join(directory, 'ratings.sqlite3');
  const movie = {
    source: 'tmdb',
    mediaType: 'movie',
    sourceId: '12',
  } as SmartDocument;
  const series = { ...movie, mediaType: 'tv' } as SmartDocument;
  try {
    assert.equal(await ratingSnapshotVersion(filename), undefined);
    await publishRatingSnapshot(filename, [{ ...rating, key: 'movie:12' }]);
    const old = await ratingSnapshotVersion(filename);
    await hydrateCatalogRatings(filename, [movie, series]);
    assert.deepEqual(movie.catalogRating, rating);
    assert.equal(series.catalogRating, undefined);

    await assert.rejects(publishRatingSnapshot(filename, []), /empty ratings/);
    assert.equal(await ratingSnapshotVersion(filename), old);
    await publishRatingSnapshot(filename, [{ ...rating, key: 'tv:12' }]);
    assert.notEqual(await ratingSnapshotVersion(filename), old);
    await hydrateCatalogRatings(filename, [movie, series]);
    assert.equal(movie.catalogRating, undefined);
    assert.deepEqual(series.catalogRating, rating);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('shrinks low-vote ratings and leaves missing evidence neutral', () => {
  assert.equal(externalRatingEvidence(undefined), 0);
  assert.equal(
    externalRatingEvidence({ ...rating, imdbVotes: 0, tomatoReviews: null }),
    0
  );
  assert.ok(
    externalRatingEvidence(rating) >
      externalRatingEvidence({ ...rating, imdbVotes: 1, tomatoReviews: 1 })
  );
});
