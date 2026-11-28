import assert from 'node:assert/strict';
import { before, describe, it, mock } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import type {
  TmdbMovieDetails,
  TmdbMovieSearchDetails,
  TmdbTvDetails,
  TmdbTvSearchDetails,
} from '@server/api/themoviedb/interfaces';
import Tvdb from '@server/api/tvdb';
import { IssueType } from '@server/constants/issue';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Issue from '@server/entity/Issue';
import IssueComment from '@server/entity/IssueComment';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { MetadataProviderType, getSettings } from '@server/lib/settings';
import { checkUser, isAuthenticated } from '@server/middleware/auth';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import movieRoutes from './movie';
import tvRoutes from './tv';

const OWNER_EMAIL = 'owner@seerr.dev';
const OWNER_PLEX_ID = 918273;
const COMMENT_BODY = 'Only visible to issue viewers';
const tvShowCalls: { tvId: number; language?: string }[] = [];
const movieCalls: { movieId: number; language?: string }[] = [];
let missingOverviewLanguage: string | undefined;
let metadataGate: Promise<void> | undefined;
let returnedId: number | undefined;

Object.defineProperty(TheMovieDb.prototype, 'getMovie', {
  get() {
    return async ({
      movieId,
      language,
    }: {
      movieId: number;
      language?: string;
    }) => {
      movieCalls.push({ movieId, language });
      if (metadataGate) await metadataGate;
      return {
        id: returnedId ?? movieId,
        genres: [],
        original_language: 'en',
        overview:
          language && language === missingOverviewLanguage ? '' : 'overview',
        keywords: { keywords: [] },
        external_ids: {},
        release_dates: { results: [] },
        credits: { cast: [], crew: [] },
        production_companies: [],
        production_countries: [],
        spoken_languages: [],
        videos: { results: [] },
      } as unknown as TmdbMovieDetails;
    };
  },
  set() {},
  configurable: true,
});

Object.defineProperty(TheMovieDb.prototype, 'getTvShow', {
  get() {
    return async ({ tvId, language }: { tvId: number; language?: string }) => {
      tvShowCalls.push({ tvId, language });
      if (metadataGate) await metadataGate;
      return {
        id: returnedId ?? tvId,
        genres: [],
        original_language: 'en',
        overview:
          language && language === missingOverviewLanguage ? '' : 'overview',
        keywords: { results: [] },
        external_ids: {},
        content_ratings: { results: [] },
        credits: { cast: [], crew: [] },
        aggregate_credits: { cast: [], crew: [] },
        seasons: [],
        networks: [],
        production_companies: [],
        production_countries: [],
        spoken_languages: [],
        origin_country: [],
        episode_run_time: [],
        created_by: [],
        videos: { results: [] },
      } as unknown as TmdbTvDetails;
    };
  },
  set() {},
  configurable: true,
});

Object.defineProperty(TheMovieDb.prototype, 'getMovieBasicDetails', {
  value: async ({ movieId }: { movieId: number }) => ({
    id: movieId,
    title: 'Test movie',
    overview: '',
    release_date: '',
  }),
  configurable: true,
});

Object.defineProperty(TheMovieDb.prototype, 'getTvBasicDetails', {
  value: async ({ tvId }: { tvId: number }) => ({
    id: tvId,
    name: 'Test series',
    overview: '',
    first_air_date: '',
  }),
  configurable: true,
});

let app: Express;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/movie', isAuthenticated(), movieRoutes);
  app.use('/tv', isAuthenticated(), tvRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

before(async () => {
  app = createApp();
});

setupTestDb();

describe('Title overview fallback', () => {
  for (const type of ['movie', 'tv'] as const) {
    it(`loads only default-language ${type} card details when its localized overview is missing`, async () => {
      const settings = getSettings();
      const originalLocale = settings.main.locale;
      settings.main.locale = 'en';
      missingOverviewLanguage = 'fr';
      movieCalls.length = 0;
      tvShowCalls.length = 0;
      const movieFallback = mock.method(
        TheMovieDb.prototype,
        'getMovieSearchDetails',
        async () =>
          ({ overview: 'Fallback overview' }) as TmdbMovieSearchDetails
      );
      const tvFallback = mock.method(
        TheMovieDb.prototype,
        'getTvSearchDetails',
        async () => ({ overview: 'Fallback overview' }) as TmdbTvSearchDetails
      );
      try {
        const agent = await loginAs('admin@seerr.dev', 'test1234');
        const res = await agent.get(`/${type}/12345?language=fr`);
        assert.equal(res.status, 200);
        assert.equal(res.body.overview, 'Fallback overview');
        assert.deepEqual(
          movieCalls,
          type === 'movie' ? [{ movieId: 12345, language: 'fr' }] : []
        );
        assert.deepEqual(
          tvShowCalls,
          type === 'tv' ? [{ tvId: 12345, language: 'fr' }] : []
        );
        assert.equal(movieFallback.mock.callCount(), type === 'movie' ? 1 : 0);
        assert.equal(tvFallback.mock.callCount(), type === 'tv' ? 1 : 0);
        if (type === 'movie') {
          assert.deepEqual(movieFallback.mock.calls[0].arguments, [
            { movieId: 12345 },
          ]);
        } else {
          assert.deepEqual(tvFallback.mock.calls[0].arguments, [
            { tvId: 12345 },
          ]);
        }
      } finally {
        missingOverviewLanguage = undefined;
        settings.main.locale = originalLocale;
        movieFallback.mock.restore();
        tvFallback.mock.restore();
      }
    });

    it(`does not repeat a ${type} lookup when the default-language overview is missing`, async () => {
      const settings = getSettings();
      const originalLocale = settings.main.locale;
      settings.main.locale = 'en';
      missingOverviewLanguage = 'en';
      movieCalls.length = 0;
      tvShowCalls.length = 0;
      const movieFallback = mock.method(
        TheMovieDb.prototype,
        'getMovieSearchDetails',
        async () => {
          throw new Error('Unexpected movie fallback');
        }
      );
      const tvFallback = mock.method(
        TheMovieDb.prototype,
        'getTvSearchDetails',
        async () => {
          throw new Error('Unexpected TV fallback');
        }
      );
      try {
        const agent = await loginAs('admin@seerr.dev', 'test1234');
        const res = await agent.get(`/${type}/12345?language=en`);
        assert.equal(res.status, 200);
        assert.equal(res.body.overview, '');
        assert.equal(
          type === 'movie' ? movieCalls.length : tvShowCalls.length,
          1
        );
        assert.equal(movieFallback.mock.callCount(), 0);
        assert.equal(tvFallback.mock.callCount(), 0);
      } finally {
        missingOverviewLanguage = undefined;
        settings.main.locale = originalLocale;
        movieFallback.mock.restore();
        tvFallback.mock.restore();
      }
    });
  }

  it('uses the alternate TV provider for a missing overview', async () => {
    const settings = getSettings();
    const originalSettings = { ...settings.metadataSettings };
    const providerCalls: { tvId: number; language?: string }[] = [];
    const getInstance = mock.method(
      Tvdb,
      'getInstance',
      async () =>
        ({
          getTvShow: async (args: { tvId: number; language?: string }) => {
            providerCalls.push(args);
            const data = await new TheMovieDb().getTvShow(args);
            return {
              ...data,
              overview: args.language ? '' : 'Provider fallback',
            };
          },
        }) as Tvdb
    );
    try {
      settings.metadataSettings = {
        ...originalSettings,
        tv: MetadataProviderType.TVDB,
      };
      const agent = await loginAs('admin@seerr.dev', 'test1234');
      const res = await agent.get('/tv/12345?language=fr');
      assert.equal(res.status, 200);
      assert.equal(res.body.overview, 'Provider fallback');
      assert.deepEqual(providerCalls, [
        { tvId: 12345, language: 'fr' },
        { tvId: 12345 },
      ]);
    } finally {
      settings.metadataSettings = originalSettings;
      getInstance.mock.restore();
    }
  });
});

describe('TV detail metadata', () => {
  it('reuses the localized TMDB result when TMDB is the metadata provider', async () => {
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    tvShowCalls.length = 0;

    const res = await agent.get('/tv/12345?language=fr');

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(tvShowCalls, [{ tvId: 12345, language: 'fr' }]);
  });

  it('still uses the configured alternate provider for localized details', async () => {
    const settings = getSettings();
    const originalSettings = { ...settings.metadataSettings };
    const providerCalls: { tvId: number; language?: string }[] = [];
    const getInstance = mock.method(
      Tvdb,
      'getInstance',
      async () =>
        ({
          getTvShow: async (args: { tvId: number; language?: string }) => {
            providerCalls.push(args);
            const data = await new TheMovieDb().getTvShow(args);
            return { ...data, overview: 'Alternate provider overview' };
          },
        }) as Tvdb
    );

    try {
      settings.metadataSettings = {
        ...originalSettings,
        tv: MetadataProviderType.TVDB,
      };
      const agent = await loginAs('admin@seerr.dev', 'test1234');
      const res = await agent.get('/tv/12345?language=fr');

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.overview, 'Alternate provider overview');
      assert.deepStrictEqual(providerCalls, [{ tvId: 12345, language: 'fr' }]);
    } finally {
      settings.metadataSettings = originalSettings;
      getInstance.mock.restore();
    }
  });
});

async function loginAs(email: string, password: string) {
  const settings = getSettings();
  const priorLocalLogin = settings.main.localLogin;
  settings.main.localLogin = true;

  try {
    const agent = request.agent(app);
    const res = await agent.post('/auth/local').send({ email, password });
    assert.strictEqual(res.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = priorLocalLogin;
  }
}

async function setViewerPermissions(permissions: number) {
  const userRepository = getRepository(User);
  const viewer = await userRepository.findOneOrFail({
    where: { email: 'demo@seerr.dev' },
  });
  viewer.permissions = permissions;
  await userRepository.save(viewer);
  return viewer;
}

async function seedMedia(mediaType: MediaType, tmdbId: number) {
  const userRepository = getRepository(User);
  const owner = await userRepository.findOneOrFail({ where: { id: 1 } });
  owner.email = OWNER_EMAIL;
  owner.plexId = OWNER_PLEX_ID;
  await userRepository.save(owner);

  const media = await getRepository(Media).save(
    new Media({
      mediaType,
      tmdbId,
      status: MediaStatus.AVAILABLE,
      status4k: MediaStatus.UNKNOWN,
    })
  );

  await getRepository(MediaRequest).save(
    new MediaRequest({
      type: mediaType,
      media,
      requestedBy: owner,
      modifiedBy: owner,
      status: MediaRequestStatus.APPROVED,
      is4k: false,
    })
  );

  const issue = await getRepository(Issue).save(
    new Issue({
      issueType: IssueType.VIDEO,
      media,
      createdBy: owner,
      problemSeason: 2,
      problemEpisode: 5,
    })
  );

  await getRepository(IssueComment).save(
    new IssueComment({ user: owner, issue, message: COMMENT_BODY })
  );

  return { media, owner };
}

const routes = [
  { path: '/movie', tmdbId: 12345, mediaType: MediaType.MOVIE },
  { path: '/tv', tmdbId: 67890, mediaType: MediaType.TV },
];

for (const { path, tmdbId, mediaType } of routes) {
  describe(`GET ${path}/:id mediaInfo`, () => {
    it('starts loading local media while title metadata is pending', async () => {
      const agent = await loginAs('admin@seerr.dev', 'test1234');
      let releaseMetadata!: () => void;
      let mediaStarted!: () => void;
      metadataGate = new Promise<void>(
        (resolve) => (releaseMetadata = resolve)
      );
      const started = new Promise<void>((resolve) => (mediaStarted = resolve));
      const getMedia = mock.method(Media, 'getMedia', async () => {
        mediaStarted();
        return undefined;
      });
      const response = agent.get(`${path}/${tmdbId}`).then((res) => res);
      let timeout: ReturnType<typeof setTimeout> | undefined;

      try {
        await Promise.race([
          started,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Media lookup did not start')),
              2000
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
        releaseMetadata();
        metadataGate = undefined;
        await response;
        getMedia.mock.restore();
      }
      assert.strictEqual((await response).status, 200);
    });

    it('loads the canonical title when the provider returns a different ID', async () => {
      const agent = await loginAs('admin@seerr.dev', 'test1234');
      returnedId = tmdbId + 1;
      const getMedia = mock.method(Media, 'getMedia', async () => undefined);
      try {
        const res = await agent.get(`${path}/${tmdbId}`);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(
          getMedia.mock.calls.map((call) => call.arguments.slice(0, 2)),
          [
            [tmdbId, mediaType],
            [tmdbId + 1, mediaType],
          ]
        );
        assert.ok(
          getMedia.mock.calls.every((call) => call.arguments[2]?.id === 1)
        );
      } finally {
        returnedId = undefined;
        getMedia.mock.restore();
      }
    });

    it('omits the requesting user’s email and plexId', async () => {
      await seedMedia(mediaType, tmdbId);
      await setViewerPermissions(Permission.REQUEST);

      const agent = await loginAs('demo@seerr.dev', 'test1234');
      const res = await agent.get(`${path}/${tmdbId}`);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.mediaInfo.requests.length, 1);

      const serialized = JSON.stringify(res.body);
      assert.ok(!serialized.includes(OWNER_EMAIL), 'email was serialized');
      assert.ok(
        !serialized.includes(String(OWNER_PLEX_ID)),
        'plexId was serialized'
      );
    });

    it('keeps the request fields the UI renders', async () => {
      await seedMedia(mediaType, tmdbId);
      await setViewerPermissions(Permission.REQUEST);

      const agent = await loginAs('demo@seerr.dev', 'test1234');
      const res = await agent.get(`${path}/${tmdbId}`);

      const { requestedBy } = res.body.mediaInfo.requests[0];
      assert.strictEqual(requestedBy.id, 1);
      assert.strictEqual(typeof requestedBy.displayName, 'string');
      assert.ok('avatar' in requestedBy);
    });

    it('hides issues from a viewer without an issue permission', async () => {
      await seedMedia(mediaType, tmdbId);
      await setViewerPermissions(Permission.REQUEST);

      const agent = await loginAs('demo@seerr.dev', 'test1234');
      const res = await agent.get(`${path}/${tmdbId}`);

      assert.deepStrictEqual(res.body.mediaInfo.issues, []);
      assert.ok(!JSON.stringify(res.body).includes(COMMENT_BODY));
    });

    for (const permission of [
      Permission.MANAGE_ISSUES,
      Permission.VIEW_ISSUES,
      Permission.CREATE_ISSUES,
    ]) {
      it(`returns issues without contents to a viewer with ${Permission[permission]}`, async () => {
        await seedMedia(mediaType, tmdbId);
        await setViewerPermissions(Permission.REQUEST | permission);

        const agent = await loginAs('demo@seerr.dev', 'test1234');
        const res = await agent.get(`${path}/${tmdbId}`);

        assert.strictEqual(res.body.mediaInfo.issues.length, 1);

        const [issue] = res.body.mediaInfo.issues;
        assert.strictEqual(issue.issueType, IssueType.VIDEO);
        assert.ok(!('comments' in issue), 'comments were serialized');
        assert.ok(!('problemSeason' in issue), 'problemSeason was serialized');
        assert.ok(
          !('problemEpisode' in issue),
          'problemEpisode was serialized'
        );

        const serialized = JSON.stringify(res.body);
        assert.ok(!serialized.includes(COMMENT_BODY));
        assert.ok(!serialized.includes(OWNER_EMAIL));
        assert.ok(!serialized.includes(String(OWNER_PLEX_ID)));
      });
    }
  });
}
