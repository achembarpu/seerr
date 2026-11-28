import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import { ANIME_KEYWORD_ID } from '@server/api/themoviedb/constants';
import type { TmdbSeasonWithEpisodes } from '@server/api/themoviedb/interfaces';
import Tvdb from '@server/api/tvdb';
import { MetadataProviderType, getSettings } from '@server/lib/settings';
import express from 'express';
import request from 'supertest';
import tvRoutes from './tv';

type SeasonArgs = { tvId: number; seasonNumber: number; language?: string };
let showCalls = 0;
let isAnime = false;
let seasonCalls: { provider: string; args: SeasonArgs }[] = [];
const makeSeason = (provider: string, args: SeasonArgs) => {
  seasonCalls.push({ provider, args });
  return {
    id: 1,
    name: provider,
    air_date: '',
    overview: '',
    season_number: args.seasonNumber,
    episodes: [],
    external_ids: {},
  } as TmdbSeasonWithEpisodes;
};
const showDescriptor = Object.getOwnPropertyDescriptor(
  TheMovieDb.prototype,
  'getTvProviderKeywords'
);
const seasonDescriptor = Object.getOwnPropertyDescriptor(
  TheMovieDb.prototype,
  'getTvSeason'
);
Object.defineProperty(TheMovieDb.prototype, 'getTvProviderKeywords', {
  get: () => async () => {
    showCalls++;
    return isAnime ? [{ id: ANIME_KEYWORD_ID }] : [];
  },
  set() {},
  configurable: true,
});
Object.defineProperty(TheMovieDb.prototype, 'getTvSeason', {
  get: () => async (args: SeasonArgs) => makeSeason('tmdb', args),
  set() {},
  configurable: true,
});
const tvdb = mock.method(
  Tvdb,
  'getInstance',
  async () =>
    ({
      getTvSeason: async (args: SeasonArgs) => makeSeason('tvdb', args),
    }) as Tvdb
);
const settings = getSettings();
const originalSettings = { ...settings.metadataSettings };
const app = express();
app.use((req, _res, next) => {
  req.locale = 'fr';
  next();
});
app.use('/tv', tvRoutes);

beforeEach(() => {
  showCalls = 0;
  isAnime = false;
  seasonCalls = [];
});
after(() => {
  settings.metadataSettings = originalSettings;
  tvdb.mock.restore();
  if (showDescriptor)
    Object.defineProperty(
      TheMovieDb.prototype,
      'getTvProviderKeywords',
      showDescriptor
    );
  else
    delete (TheMovieDb.prototype as Partial<TheMovieDb>).getTvProviderKeywords;
  if (seasonDescriptor)
    Object.defineProperty(
      TheMovieDb.prototype,
      'getTvSeason',
      seasonDescriptor
    );
  else delete (TheMovieDb.prototype as Partial<TheMovieDb>).getTvSeason;
});

describe('TV season metadata lookup', () => {
  for (const provider of [
    MetadataProviderType.TMDB,
    MetadataProviderType.TVDB,
  ]) {
    it(`loads ${provider} seasons directly when both providers match`, async () => {
      settings.metadataSettings = { tv: provider, anime: provider };
      const res = await request(app).get('/tv/42/season/3').expect(200);
      assert.equal(res.body.name, provider);
      assert.equal(showCalls, 0);
      assert.deepEqual(seasonCalls, [
        { provider, args: { tvId: 42, seasonNumber: 3, language: 'fr' } },
      ]);
    });
  }
  for (const anime of [false, true]) {
    it(`checks show metadata for mixed providers and selects ${anime ? 'anime' : 'TV'}`, async () => {
      settings.metadataSettings = {
        tv: MetadataProviderType.TMDB,
        anime: MetadataProviderType.TVDB,
      };
      isAnime = anime;
      const res = await request(app)
        .get('/tv/42/season/3?language=ja')
        .expect(200);
      const provider = anime ? 'tvdb' : 'tmdb';
      assert.equal(res.body.name, provider);
      assert.equal(showCalls, 1);
      assert.deepEqual(seasonCalls, [
        { provider, args: { tvId: 42, seasonNumber: 3, language: 'ja' } },
      ]);
    });
  }
});
