import ExternalAPI from '@server/api/externalapi';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import Season from '@server/entity/Season';
import { User } from '@server/entity/User';
import {
  DuplicateWatchlistRequestError,
  Watchlist,
} from '@server/entity/Watchlist';
import { setupTestDb } from '@server/test/db';
import assert from 'node:assert/strict';
import { it } from 'node:test';

setupTestDb();

for (const type of [MediaType.MOVIE, MediaType.TV]) {
  it(`adds ${type} watchlist items with compact metadata and checks duplicates per user`, async (t) => {
    const get = t.mock.method(
      ExternalAPI.prototype as unknown as {
        get: (
          endpoint: string,
          config: { params: Record<string, unknown> }
        ) => Promise<unknown>;
      },
      'get',
      async () => ({
        id: 9823600,
        external_ids: type === MediaType.TV ? { tvdb_id: 123 } : {},
      })
    );
    const [first, second] = await Promise.all([
      getRepository(User).findOneByOrFail({ id: 1 }),
      getRepository(User).findOneByOrFail({ id: 2 }),
    ]);
    const watchlistRequest = {
      tmdbId: 9823600,
      mediaType: type,
      title: 'Test',
    };
    const added = await Watchlist.createWatchlist({
      watchlistRequest,
      user: first,
    });
    assert.equal(added.media.tmdbId, 9823600);
    assert.equal(
      added.media.tvdbId ?? undefined,
      type === MediaType.TV ? 123 : undefined
    );
    await assert.rejects(
      Watchlist.createWatchlist({ watchlistRequest, user: first }),
      DuplicateWatchlistRequestError
    );
    await Watchlist.createWatchlist({ watchlistRequest, user: second });
    assert.equal(await getRepository(Watchlist).count(), 2);
    const [endpoint, config] = get.mock.calls[0].arguments as unknown as [
      string,
      { params: Record<string, unknown> },
    ];
    assert.equal(endpoint, `/${type}/9823600`);
    assert.equal(config.params.append_to_response, 'keywords,external_ids');
  });
}

it('preserves existing series and seasons when adding it to the watchlist', async (t) => {
  t.mock.method(
    ExternalAPI.prototype as unknown as { get: () => Promise<unknown> },
    'get',
    async () => ({ id: 9823601, external_ids: { tvdb_id: 456 } })
  );
  const media = await getRepository(Media).save(
    new Media({
      tmdbId: 9823601,
      mediaType: MediaType.TV,
      status: MediaStatus.AVAILABLE,
    }),
    { listeners: false }
  );
  await getRepository(Season).save(
    new Season({
      media: Promise.resolve(media),
      seasonNumber: 1,
      status: MediaStatus.AVAILABLE,
    }),
    { listeners: false }
  );
  const user = await getRepository(User).findOneByOrFail({ id: 1 });
  const added = await Watchlist.createWatchlist({
    watchlistRequest: { tmdbId: 9823601, mediaType: MediaType.TV },
    user,
  });
  assert.equal(added.media.id, media.id);
  const stored = await getRepository(Media).findOneByOrFail({ id: media.id });
  assert.equal(stored.status, MediaStatus.AVAILABLE);
  assert.deepEqual(
    stored.seasons.map((season) => season.seasonNumber),
    [1]
  );
});
