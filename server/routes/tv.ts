import { getMetadataProvider } from '@server/api/metadata';
import RottenTomatoes from '@server/api/rating/rottentomatoes';
import TheMovieDb from '@server/api/themoviedb';
import { ANIME_KEYWORD_ID } from '@server/api/themoviedb/constants';
import type { TmdbKeyword } from '@server/api/themoviedb/interfaces';
import { MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { Watchlist } from '@server/entity/Watchlist';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { mapTvResult } from '@server/models/Search';
import { mapSeasonWithEpisodes, mapTvDetails } from '@server/models/Tv';
import { Router } from 'express';
import { rankedTitlePage } from './titleRecommendations';

const tvRoutes = Router();

tvRoutes.get('/:id', async (req, res, next) => {
  const tmdb = new TheMovieDb();
  const requestedId = Number(req.params.id);

  try {
    const language = (req.query.language as string) ?? req.locale;
    const [tmdbTv, onUserWatchlist, requestedMedia] = await Promise.all([
      tmdb.getTvShow({ tvId: requestedId, language }),
      getRepository(Watchlist).exist({
        where: {
          tmdbId: requestedId,
          mediaType: MediaType.TV,
          requestedBy: {
            id: req.user?.id,
          },
        },
      }),
      Media.getMedia(requestedId, MediaType.TV, req.user),
    ]);
    const metadataProvider = tmdbTv.keywords.results.some(
      (keyword: TmdbKeyword) => keyword.id === ANIME_KEYWORD_ID
    )
      ? await getMetadataProvider('anime')
      : await getMetadataProvider('tv');
    const tv =
      metadataProvider instanceof TheMovieDb
        ? tmdbTv
        : await metadataProvider.getTvShow({
            tvId: requestedId,
            language,
          });
    const media =
      tv.id === requestedId
        ? requestedMedia
        : await Media.getMedia(tv.id, MediaType.TV, req.user);

    const data = mapTvDetails(tv, media?.filter(req.user), onUserWatchlist);

    // TMDB's fallback only needs an overview; alternate providers keep their
    // existing full-detail lookup.
    if (!data.overview) {
      if (metadataProvider instanceof TheMovieDb) {
        const defaultLanguage = getSettings().main.locale || 'en';
        if ((language ?? defaultLanguage) !== defaultLanguage) {
          const fallback = await tmdb.getTvSearchDetails({ tvId: requestedId });
          data.overview = fallback.overview;
        }
      } else {
        const fallback = await metadataProvider.getTvShow({
          tvId: requestedId,
        });
        data.overview = fallback.overview;
      }
    }

    return res.status(200).json(data);
  } catch (e) {
    logger.debug('Something went wrong retrieving series', {
      label: 'API',
      errorMessage: e.message,
      tvId: req.params.id,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve series.',
    });
  }
});

tvRoutes.get('/:id/season/:seasonNumber', async (req, res, next) => {
  try {
    const { tv, anime } = getSettings().metadataSettings;
    let providerType: 'tv' | 'anime' = 'tv';
    if (tv !== anime) {
      const tmdb = new TheMovieDb();
      const keywords = await tmdb.getTvProviderKeywords({
        tvId: Number(req.params.id),
      });
      if (
        keywords.some((keyword: TmdbKeyword) => keyword.id === ANIME_KEYWORD_ID)
      ) {
        providerType = 'anime';
      }
    }
    const metadataProvider = await getMetadataProvider(providerType);

    const season = await metadataProvider.getTvSeason({
      tvId: Number(req.params.id),
      seasonNumber: Number(req.params.seasonNumber),
      language: (req.query.language as string) ?? req.locale,
    });

    return res.status(200).json(mapSeasonWithEpisodes(season));
  } catch (e) {
    logger.debug('Something went wrong retrieving season', {
      label: 'API',
      errorMessage: e.message,
      tvId: req.params.id,
      seasonNumber: req.params.seasonNumber,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve season.',
    });
  }
});

tvRoutes.get('/:id/recommendations', async (req, res, next) => {
  const tmdb = new TheMovieDb();

  try {
    const ranked = await rankedTitlePage(
      'tv',
      String(req.params.id),
      Number(req.query.page ?? 1),
      (req.query.language as string) ?? req.locale,
      'related',
      req.user
    );
    if (ranked) return res.status(200).json(ranked);

    const results = await tmdb.getTvRecommendations({
      tvId: Number(req.params.id),
      page: Number(req.query.page),
      language: (req.query.language as string) ?? req.locale,
    });

    const media = await Media.getRelatedMedia(
      req.user,
      results.results.map((result) => ({
        tmdbId: result.id,
        mediaType: MediaType.TV,
      })),
      { includeActiveRequest: true }
    );

    return res.status(200).json({
      page: results.page,
      totalPages: results.total_pages,
      totalResults: results.total_results,
      results: results.results.map((result) =>
        mapTvResult(
          result,
          media.find(
            (req) => req.tmdbId === result.id && req.mediaType === MediaType.TV
          )
        )
      ),
    });
  } catch (e) {
    logger.debug('Something went wrong retrieving series recommendations', {
      label: 'API',
      errorMessage: e.message,
      tvId: req.params.id,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve series recommendations.',
    });
  }
});

tvRoutes.get('/:id/similar', async (req, res, next) => {
  const tmdb = new TheMovieDb();

  try {
    const ranked = await rankedTitlePage(
      'tv',
      String(req.params.id),
      Number(req.query.page ?? 1),
      (req.query.language as string) ?? req.locale,
      'similar',
      req.user
    );
    if (ranked) return res.status(200).json(ranked);

    const results = await tmdb.getTvSimilar({
      tvId: Number(req.params.id),
      page: Number(req.query.page),
      language: (req.query.language as string) ?? req.locale,
    });

    const media = await Media.getRelatedMedia(
      req.user,
      results.results.map((result) => ({
        tmdbId: result.id,
        mediaType: MediaType.TV,
      })),
      { includeActiveRequest: true }
    );

    return res.status(200).json({
      page: results.page,
      totalPages: results.total_pages,
      totalResults: results.total_results,
      results: results.results.map((result) =>
        mapTvResult(
          result,
          media.find(
            (req) => req.tmdbId === result.id && req.mediaType === MediaType.TV
          )
        )
      ),
    });
  } catch (e) {
    logger.debug('Something went wrong retrieving similar series', {
      label: 'API',
      errorMessage: e.message,
      tvId: req.params.id,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve similar series.',
    });
  }
});

tvRoutes.get('/:id/ratings', async (req, res, next) => {
  const tmdb = new TheMovieDb();
  const rtapi = new RottenTomatoes();

  try {
    const tv = await tmdb.getTvBasicDetails({
      tvId: Number(req.params.id),
    });

    const rtratings = await rtapi.getTVRatings(
      tv.name,
      tv.first_air_date ? Number(tv.first_air_date.slice(0, 4)) : undefined
    );

    if (!rtratings) {
      return next({
        status: 404,
        message: 'Rotten Tomatoes ratings not found.',
      });
    }

    return res.status(200).json(rtratings);
  } catch (e) {
    logger.debug('Something went wrong retrieving series ratings', {
      label: 'API',
      errorMessage: e.message,
      tvId: req.params.id,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve series ratings.',
    });
  }
});

export default tvRoutes;
