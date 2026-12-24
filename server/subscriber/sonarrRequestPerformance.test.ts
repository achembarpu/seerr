import SonarrAPI, {
  type AddSeriesOptions,
  type SonarrSeries,
} from '@server/api/servarr/sonarr';
import TheMovieDb from '@server/api/themoviedb';
import { ANIME_KEYWORD_ID } from '@server/api/themoviedb/constants';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import { getSettings, type SonarrSettings } from '@server/lib/settings';
import { MediaRequestSubscriber } from '@server/subscriber/MediaRequestSubscriber';
import axios, { type AxiosResponse } from 'axios';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { EntityManager } from 'typeorm';

for (const anime of [false, true]) {
  it(`reuses request metadata when sending ${anime ? 'anime' : 'TV'} to Sonarr`, async (t) => {
    const settings = getSettings();
    const previousSonarr = settings.sonarr;
    settings.sonarr = [
      {
        id: 5,
        isDefault: true,
        is4k: false,
        hostname: '127.0.0.1',
        port: 8989,
        apiKey: 'test',
        activeDirectory: '/tv',
        activeProfileId: 1,
        seriesType: 'standard',
        animeSeriesType: 'anime',
        tagRequests: false,
        tags: [],
        animeTags: [],
        enableSeasonFolders: true,
      } as unknown as SonarrSettings,
    ];
    t.after(() => {
      settings.sonarr = previousSonarr;
    });

    const tvId = anime ? 9823801 : 9823800;
    const previousAdapter = axios.defaults.adapter;
    let upstreamCalls = 0;
    const appendOptions: string[] = [];
    axios.defaults.adapter = async (config) => {
      upstreamCalls++;
      assert.equal(config.url, `/tv/${tvId}`);
      appendOptions.push(config.params.append_to_response);
      return {
        data: {
          id: tvId,
          name: 'Test Series',
          genres: [],
          original_language: 'en',
          seasons: [{ season_number: 1, episode_count: 5 }],
          external_ids: { tvdb_id: 123 },
          keywords: { results: anime ? [{ id: ANIME_KEYWORD_ID }] : [] },
          videos: { results: [] },
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      } as AxiosResponse;
    };
    t.after(() => {
      axios.defaults.adapter = previousAdapter;
    });

    const tmdb = new TheMovieDb();
    await tmdb.getTvRequestDetails({ tvId });
    assert.deepEqual(appendOptions, ['keywords,external_ids']);
    let submitted: AddSeriesOptions | undefined;
    t.mock.method(
      SonarrAPI.prototype,
      'addSeries',
      (options: AddSeriesOptions) => {
        submitted = options;
        // The real call is deliberately detached; do not perform its follow-up writes.
        return new Promise<SonarrSeries>(() => undefined);
      }
    );
    const media = new Media({
      id: 1,
      tmdbId: tvId,
      mediaType: MediaType.TV,
      status: MediaStatus.PENDING,
      seasons: [],
    });
    const entity = new MediaRequest({
      id: 1,
      type: MediaType.TV,
      status: MediaRequestStatus.APPROVED,
      media,
      requestedBy: new User({ id: 1 }),
      is4k: false,
      serverId: 5,
      seasons: [new SeasonRequest({ seasonNumber: 1 })],
    });
    const manager = {
      getRepository: () => ({
        findOne: async () => media,
        save: async (value: unknown) => value,
      }),
    } as unknown as EntityManager;
    await new MediaRequestSubscriber().sendToSonarr(entity, manager);
    assert.equal(upstreamCalls, 1);
    assert.equal(submitted?.title, 'Test Series');
    assert.equal(submitted?.tvdbid, 123);
    assert.equal(submitted?.seriesType, anime ? 'anime' : 'standard');
    assert.deepEqual(submitted?.seasons, [1]);
  });
}
