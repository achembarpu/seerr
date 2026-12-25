import TheMovieDb from '@server/api/themoviedb';
import type { TmdbSearchMultiResponse } from '@server/api/themoviedb/interfaces';
import { MediaStatus } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import { RecommendationFeedback } from '@server/entity/RecommendationFeedback';
import type { User } from '@server/entity/User';
import { Watchlist } from '@server/entity/Watchlist';
import plexWatchHistory from '@server/lib/plexWatchHistory';
import { findSearchProvider } from '@server/lib/search';
import { splitTitleYear } from '@server/lib/searchIndex/ranking';
import searchIndex from '@server/lib/searchIndex/service';
import {
  explainMatch,
  explanationTerms,
} from '@server/lib/smartSearch/explanation';
import {
  SmartRankingUnavailable,
  gemmaSearchBudgetMs,
  gemmaSearchEnabled,
} from '@server/lib/smartSearch/gemmaSearch';
import {
  recommendationKey,
  recommendationLimit,
  recommendationPageSize,
  recommendationPreviewLimit,
  recommendationSeedLookback,
  type RecommendationSeed,
} from '@server/lib/smartSearch/recommendations';
import smartSearch, {
  SimilarTitlesTimeout,
} from '@server/lib/smartSearch/service';
import type { SmartMatch } from '@server/lib/smartSearch/store';
import type {
  InferredFilterKey,
  SmartFilters,
  SmartMediaType,
} from '@server/lib/smartSearch/types';
import logger from '@server/logger';
import type {
  MatchExplanation,
  MovieResult,
  TvResult,
} from '@server/models/Search';
import {
  mapMovieDetailsToResult,
  mapMovieResult,
  mapSearchResults,
  mapTvDetailsToResult,
  mapTvResult,
  mediaByIdentity,
} from '@server/models/Search';
import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { LRUCache } from 'lru-cache';
import { setTimeout as delay } from 'node:timers/promises';
import { In } from 'typeorm';

const searchRoutes = Router();

const smartFilters = (query: Record<string, unknown>): SmartFilters => {
  const numeric = (name: string): number | undefined => {
    const value = query[name];
    if (typeof value !== 'string' && typeof value !== 'number')
      return undefined;
    if (typeof value === 'string' && !value.trim()) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  return {
    mediaType:
      query.mediaType === 'movie' || query.mediaType === 'tv'
        ? query.mediaType
        : undefined,
    language:
      typeof query.originalLanguage === 'string' && query.originalLanguage
        ? query.originalLanguage
        : undefined,
    yearFrom: numeric('yearFrom'),
    yearTo: numeric('yearTo'),
    genre: numeric('genre'),
    minRating: numeric('minRating'),
    minVotes: numeric('minVotes'),
  };
};

const recommendationWindow = (query: Record<string, unknown>) => {
  const preview = query.preview === true || query.preview === 'true';
  const input = Number(query.page ?? 1);
  const page = !preview && Number.isSafeInteger(input) && input > 0 ? input : 1;
  const size = preview ? recommendationPreviewLimit : recommendationPageSize;
  const offset = (page - 1) * size;
  const limit = preview
    ? size
    : Math.min(recommendationLimit, offset + size + 1);
  return { preview, page, size, offset, limit };
};

type MediaCard = MovieResult | TvResult;

const attachMediaInfo = async (
  cards: MediaCard[],
  user: User | undefined,
  includeActiveRequest = false
) => {
  const related = await Media.getRelatedMedia(
    user,
    cards.map((card) => ({ tmdbId: card.id, mediaType: card.mediaType })),
    { includeActiveRequest }
  );
  const byIdentity = mediaByIdentity(related);
  return cards.map((card) => ({
    ...card,
    mediaInfo: byIdentity.get(`${card.mediaType}:${card.id}`),
  }));
};

const smartCards = (
  matches: SmartMatch[],
  user: User | undefined,
  context: {
    query?: string;
    basis?: MatchExplanation['basis'];
    related?: boolean;
  } = {}
) => {
  const terms = context.query ? explanationTerms(context.query) : [];
  return attachMediaInfo(
    matches.map((match) => ({
      ...(match.document.card as unknown as MediaCard),
      matchExplanation: explainMatch(
        match,
        terms,
        match.seedBasis ?? context.basis
      ),
    })),
    user,
    context.related
  );
};

// Preserve localized, resolved cards across overlapping queries. User-specific
// request, watchlist and availability status is always attached afterwards.
const titleCards = new LRUCache<string, MediaCard | false>({
  max: 2048,
  ttl: 60 * 60 * 1000,
});

// An autocomplete edit often needs cards already being resolved for the
// previous text. Share in-flight requests without holding on to completed ones.
const pendingTitleCards = new Map<string, Promise<MediaCard | false>>();

const titleCardBudget = 1800;
const suggestionBudget = 2300;
const titleSearchBudget = 3000;

// Reserve time for Express to serialize and flush the response. Late work
// must not write headers or start a new fallback after this budget expires.
const smartReadBudget = 1900;

const smartReadTimeout = (res: Response) =>
  res
    .set('Cache-Control', 'no-store')
    .set('Retry-After', '1')
    .status(503)
    .json({ message: 'Smart discovery took too long. Try again.' });

const titleSearchUnavailable = (res: Response) =>
  res
    .set('Cache-Control', 'no-store')
    .set('Retry-After', '1')
    .status(503)
    .json({ results: [], message: 'Title search is temporarily unavailable.' });

const boundedSearchRead =
  (
    read: (
      req: Request,
      res: Response,
      signal: AbortSignal,
      deadline: number
    ) => Promise<unknown>,
    readBudget = () => smartReadBudget,
    onTimeout = smartReadTimeout
  ): RequestHandler =>
  async (req, res, next) => {
    const budget = readBudget();
    const controller = new AbortController();
    const deadline = performance.now() + budget;
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.headersSent && !res.destroyed) onTimeout(res);
    }, budget);
    const disconnect = () => {
      clearTimeout(timer);
      controller.abort();
    };
    res.once('close', disconnect);
    try {
      await read(req, res, controller.signal, deadline);
    } catch (error) {
      if (!controller.signal.aborted) next(error);
    } finally {
      clearTimeout(timer);
      res.off('close', disconnect);
    }
  };

searchRoutes.post('/smart/warmup', async (req, res) => {
  if (!req.user)
    return res.status(401).json({ message: 'User missing from request.' });
  const wait = new AbortController();
  const disconnect = () => wait.abort();
  res.once('close', disconnect);
  try {
    const ready = await Promise.race([
      smartSearch.warmUp().then(() => true),
      delay(10_000, false, { signal: wait.signal }),
    ]);
    if (!res.destroyed) res.status(ready ? 204 : 202).end();
  } catch (error) {
    if (!wait.signal.aborted) throw error;
  } finally {
    res.off('close', disconnect);
    disconnect();
  }
});

searchRoutes.get(
  '/smart',
  boundedSearchRead(
    async (req, res, signal, deadline) => {
      const query =
        typeof req.query.query === 'string' ? req.query.query.trim() : '';
      const status = smartSearch.status();
      if (!query || !status.enabled)
        return res.status(200).json({
          results: [],
          enabled: status.enabled,
          ready: status.count > 0,
        });
      const language = (req.query.language as string) ?? req.locale;
      const filters = smartFilters(req.query);
      const options = {
        ignoreInferred: (typeof req.query.ignoreInferred === 'string'
          ? req.query.ignoreInferred.split(',')
          : req.query.ignoreInferred) as InferredFilterKey[] | undefined,
        ...(req.query.mediaType === 'short' && { shortFilmsOnly: true }),
      };
      if (smartSearch.searchNeedsWarmup()) {
        const warming = smartSearch.warmUp(query.slice(0, 500), language, {
          filters,
          options,
          deadline,
        });
        if (!gemmaSearchEnabled())
          return res.set('Cache-Control', 'no-store').status(202).json({
            enabled: true,
            warming: true,
          });
        await warming;
        signal.throwIfAborted();
      }
      const ranked = await smartSearch
        .search(
          query.slice(0, 500),
          filters,
          language,
          signal,
          options,
          deadline
        )
        .catch((error: unknown) => {
          if (error instanceof SmartRankingUnavailable) return undefined;
          throw error;
        });
      if (!ranked) {
        signal.throwIfAborted();
        return res
          .set('Cache-Control', 'no-store')
          .set('Retry-After', '1')
          .status(503)
          .json({
            message: 'Smart Search ranking is unavailable. Try again.',
          });
      }
      const { matches, inferredFilters, ranking } = ranked;
      signal.throwIfAborted();
      const results = (
        await smartCards(matches, req.user, { query: query.slice(0, 500) })
      ).map((card, index) => ({
        ...card,
        matchScore: matches[index].score,
        searchMethods: matches[index].methods,
      }));
      signal.throwIfAborted();
      return res.status(200).json({
        results,
        inferredFilters,
        ranking,
        enabled: true,
        ready: smartSearch.status().count > 0,
      });
    },
    () => (gemmaSearchEnabled() ? gemmaSearchBudgetMs : smartReadBudget)
  )
);

searchRoutes.get(
  '/smart/recommendations',
  boundedSearchRead(async (req, res, signal, deadline) => {
    if (!req.user)
      return res.status(401).json({ message: 'User missing from request.' });
    res.set('Cache-Control', 'private, no-store');
    const filters = smartFilters(req.query);
    const { preview, page, size, offset, limit } = recommendationWindow(
      req.query
    );
    const depth = preview ? { preview, limit, deadline } : { limit, deadline };

    const userId = req.user.id;
    const timestamp = (date: Date | undefined) => {
      const seconds = date?.getTime();
      return seconds && Number.isFinite(seconds) ? seconds / 1000 : undefined;
    };
    const requestedTitles = async () => {
      const requests = await getRepository(MediaRequest).find({
        where: { requestedBy: { id: userId } },
        select: {
          id: true,
          createdAt: true,
          media: { id: true, tmdbId: true, mediaType: true },
        },
        relations: { media: true },
        loadEagerRelations: false,
        order: { createdAt: 'DESC', id: 'DESC' },
        take: recommendationSeedLookback,
      });
      const seeds = new Map<string, RecommendationSeed>();
      for (const { media, createdAt } of requests) {
        if (
          !media?.tmdbId ||
          (media.mediaType !== 'movie' && media.mediaType !== 'tv')
        )
          continue;
        const type = media.mediaType;
        const id = String(media.tmdbId);
        const key = recommendationKey(type, id);
        const recordedAt = timestamp(createdAt);
        if (!seeds.has(key))
          seeds.set(key, {
            type,
            id,
            basis: 'requests',
            ...(recordedAt && { recordedAt }),
          });
      }
      return [...seeds.values()];
    };
    const [watched, feedback, requested, saved] = await Promise.all([
      plexWatchHistory.titles(req.user),
      getRepository(RecommendationFeedback).find({
        where: { userId: req.user.id },
        select: {
          mediaType: true,
          tmdbId: true,
          preference: true,
          updated: true,
        },
        order: { updated: 'DESC', mediaType: 'ASC', tmdbId: 'ASC' },
      }),
      requestedTitles(),
      getRepository(Watchlist).find({
        where: { requestedBy: { id: userId } },
        select: { id: true, mediaType: true, tmdbId: true, createdAt: true },
        loadEagerRelations: false,
        order: { createdAt: 'DESC', id: 'DESC' },
        take: recommendationSeedLookback,
      }),
    ]);
    signal.throwIfAborted();
    const interests = new Map(
      requested.map((entry) => [recommendationKey(entry.type, entry.id), entry])
    );
    for (const { mediaType: type, tmdbId, createdAt } of saved) {
      if (!tmdbId || (type !== 'movie' && type !== 'tv')) continue;
      const id = String(tmdbId);
      const key = recommendationKey(type, id);
      const recordedAt = timestamp(createdAt);
      const previous = interests.get(key);
      if (previous) {
        if (recordedAt && recordedAt > (previous.recordedAt ?? 0))
          interests.set(key, { ...previous, recordedAt });
      } else
        interests.set(key, {
          type,
          id,
          basis: 'watchlist',
          ...(recordedAt && { recordedAt }),
        });
    }
    const intended = [...interests.values()];
    const liked: RecommendationSeed[] = [];
    const dismissed: RecommendationSeed[] = [];
    for (const { mediaType, tmdbId, preference, updated } of feedback) {
      const title = { type: mediaType, id: String(tmdbId) };
      if (preference === 'more') {
        const recordedAt = Date.parse(updated) / 1000;
        liked.push({
          ...title,
          ...(Number.isFinite(recordedAt) && recordedAt > 0 && { recordedAt }),
        });
      } else dismissed.push(title);
    }
    const personal: RecommendationSeed[] = [
      ...liked
        .slice(0, 6)
        .map((title) => ({ ...title, basis: 'feedback' as const })),
      ...watched.map(({ type, id, viewedAt }) => ({
        type,
        id,
        viewedAt,
        basis: 'history' as const,
      })),
    ];
    const known = [...liked, ...watched, ...intended];
    const fallbackOptions =
      watched.length || feedback.length || saved.length
        ? { ...depth, localOnly: true, dismissed, exclude: known }
        : { ...depth, ...(known.length && { exclude: known }) };
    let matches = personal.length
      ? await smartSearch.recommendations(personal, filters, req.locale, {
          ...depth,
          localOnly: true,
          dismissed,
          exclude: liked,
          ...(intended.length ? { supplemental: intended } : {}),
        })
      : [];
    signal.throwIfAborted();
    let basis: NonNullable<MatchExplanation['basis']> | 'none' = matches.length
      ? (matches[0].seedBasis ?? (liked.length ? 'feedback' : 'history'))
      : 'none';
    if (!matches.length && intended.length) {
      matches = await smartSearch.recommendations(
        intended,
        filters,
        req.locale,
        fallbackOptions
      );
      signal.throwIfAborted();
      if (matches.length)
        basis = matches[0].seedBasis ?? intended[0].basis ?? 'requests';
    }
    if (!matches.length) {
      const available = In([
        MediaStatus.AVAILABLE,
        MediaStatus.PARTIALLY_AVAILABLE,
      ]);
      const library = await getRepository(Media).find({
        select: { mediaType: true, tmdbId: true },
        where: [{ status: available }, { status4k: available }],
        loadEagerRelations: false,
        order: { mediaAddedAt: 'DESC', id: 'DESC' },
        take: recommendationSeedLookback,
      });
      signal.throwIfAborted();
      const librarySeeds = library
        .filter(
          (media) =>
            media.tmdbId &&
            (media.mediaType === 'movie' || media.mediaType === 'tv')
        )
        .map((media) => ({
          type: media.mediaType as SmartMediaType,
          id: String(media.tmdbId),
          basis: 'library' as const,
        }));
      matches = librarySeeds.length
        ? await smartSearch.recommendations(
            librarySeeds,
            filters,
            req.locale,
            fallbackOptions
          )
        : [];
      signal.throwIfAborted();
      if (matches.length) basis = 'library';
      else if (!known.length && !librarySeeds.length) {
        matches = await smartSearch.catalogDiscovery(
          filters,
          req.locale,
          [...known, ...librarySeeds],
          limit,
          dismissed
        );
        if (matches.length) basis = 'catalog';
      }
    }
    signal.throwIfAborted();
    const results = await smartCards(
      matches.slice(offset, offset + size),
      req.user,
      {
        related: true,
        basis: basis === 'none' ? undefined : basis,
      }
    );
    signal.throwIfAborted();
    return res.status(200).json({
      page,
      totalPages: preview ? 1 : Math.max(1, Math.ceil(matches.length / size)),
      totalResults: preview ? results.length : matches.length,
      results,
      basis,
    });
  })
);

searchRoutes.put('/smart/recommendations/feedback', async (req, res, next) => {
  try {
    if (!req.user)
      return res.status(401).json({ message: 'User missing from request.' });
    const { mediaType, id, feedback } = req.body ?? {};
    if (
      (mediaType !== 'movie' && mediaType !== 'tv') ||
      !Number.isInteger(id) ||
      id < 1 ||
      id > 2147483647 ||
      (feedback !== 'more' && feedback !== 'less' && feedback !== null)
    )
      return res
        .status(400)
        .json({ message: 'Invalid recommendation feedback.' });

    const feedbackRepository = getRepository(RecommendationFeedback);
    const identity = { userId: req.user.id, mediaType, tmdbId: id };
    if (feedback === null) await feedbackRepository.delete(identity);
    else
      await feedbackRepository.upsert(
        {
          ...identity,
          preference: feedback,
          updated: new Date().toISOString(),
        },
        ['userId', 'mediaType', 'tmdbId']
      );
    res.set('Cache-Control', 'private, no-store');
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
});

searchRoutes.get(
  '/smart/similar',
  boundedSearchRead(async (req, res, signal, deadline) => {
    const type = req.query.mediaType as SmartMediaType;
    const { preview, page, size, offset, limit } = recommendationWindow(
      req.query
    );
    const matches = await smartSearch
      .similar(
        type,
        String(req.query.id),
        smartFilters(req.query),
        (req.query.language as string) ?? req.locale,
        { limit, deadline }
      )
      .catch((error: unknown) => {
        if (error instanceof SimilarTitlesTimeout) return undefined;
        throw error;
      });
    signal.throwIfAborted();
    if (!matches) return smartReadTimeout(res);
    const results = await smartCards(
      matches.slice(offset, offset + size),
      req.user,
      { related: true }
    );
    signal.throwIfAborted();
    return res.status(200).json({
      page,
      totalPages: preview ? 1 : Math.max(1, Math.ceil(matches.length / size)),
      totalResults: preview ? results.length : matches.length,
      results,
    });
  })
);

const suggestTitles = async (
  req: Request,
  res: Response,
  signal: AbortSignal,
  deadline: number
) => {
  const query =
    typeof req.query.query === 'string' ? req.query.query.trim() : '';
  if (
    Array.from(query).length < 2 ||
    query.length > 120 ||
    findSearchProvider(query.toLowerCase())
  )
    return res.status(200).json({ results: [] });
  const cardDeadline = deadline - (suggestionBudget - titleCardBudget);
  const cardTimer = new AbortController();
  const stopCardTimer = () => cardTimer.abort();
  signal.addEventListener('abort', stopCardTimer, { once: true });
  const cardsExpired = delay(
    Math.max(0, cardDeadline - performance.now()),
    undefined,
    {
      signal: cardTimer.signal,
    }
  ).catch(() => undefined);
  try {
    const { title, year } = splitTitleYear(query);
    const matches = await searchIndex.search(title, 40, signal);
    signal.throwIfAborted();
    const tmdb = new TheMovieDb({ timeout: suggestionBudget });
    const language = (req.query.language as string) ?? req.locale;
    const getIndexedCards = async (type: 'movie' | 'tv') => {
      const ids = matches
        .filter((match) => match.source !== 'imdb' && match.mediaType === type)
        .map((match) => match.sourceId);
      const indexed = ids.length
        ? await smartSearch
            .indexedTitleCards(type, ids, language ?? 'en', cardTimer.signal)
            .catch(() => [])
        : [];
      return new Map(
        indexed.map(({ sourceId, card }) => [
          sourceId,
          card as unknown as MediaCard,
        ])
      );
    };
    const indexedCards = {
      movie: getIndexedCards('movie'),
      tv: getIndexedCards('tv'),
    };

    const results: MediaCard[] = [];
    const scores: number[] = [];
    const seen = new Set<string>();
    let incomplete = false;
    // Most requests resolve in one wave. Keep scanning past invalid mappings
    // and duplicates, preserving fuzzy rank regardless of response order.
    for (
      let offset = 0;
      offset < matches.length && results.length < 15 && !incomplete;
      offset += 20
    ) {
      signal.throwIfAborted();
      const batch = matches.slice(offset, offset + 20);
      const resolved = batch
        .map(async (match): Promise<MediaCard | false | undefined> => {
          const { source, mediaType, sourceId } = match;
          const id = `${mediaType}:${sourceId}`;
          const key = JSON.stringify([language, source, id]);
          const cached = titleCards.get(key);
          if (cached !== undefined) return cached;
          const local =
            source !== 'imdb'
              ? (await indexedCards[mediaType]).get(sourceId)
              : undefined;
          cardTimer.signal.throwIfAborted();
          // The indexed card is already current enough for search and needs no
          // per-title request. Don't cache it independently of the index.
          if (local) return local;
          const pending = pendingTitleCards.get(key);
          if (pending) return pending;
          if (performance.now() >= cardDeadline) return undefined;
          const lookup = (async (): Promise<MediaCard | false> => {
            let card: MediaCard | false;
            if (source === 'imdb') {
              const result = await tmdb.getByExternalId({
                externalId: sourceId,
                type: 'imdb',
                language,
              });
              card =
                mediaType === 'movie'
                  ? !!result.movie_results[0] &&
                    mapMovieResult(result.movie_results[0])
                  : !!result.tv_results[0] && mapTvResult(result.tv_results[0]);
            } else {
              card =
                mediaType === 'movie'
                  ? mapMovieResult(
                      mapMovieDetailsToResult(
                        await tmdb.getMovieSearchDetails({
                          movieId: Number(sourceId),
                          language,
                        })
                      )
                    )
                  : mapTvResult(
                      mapTvDetailsToResult(
                        await tmdb.getTvSearchDetails({
                          tvId: Number(sourceId),
                          language,
                        })
                      )
                    );
            }
            titleCards.set(
              key,
              card,
              card ? undefined : { ttl: 5 * 60 * 1000 }
            );
            return card;
          })();
          if (pendingTitleCards.size < 256) pendingTitleCards.set(key, lookup);
          try {
            return await lookup;
          } finally {
            if (pendingTitleCards.get(key) === lookup)
              pendingTitleCards.delete(key);
          }
        })
        .map((lookup) => lookup.catch(() => false as const));
      for (const [index, result] of resolved.entries()) {
        // Even after the deadline, take cards that have already resolved.
        // Iterating the original list keeps their relative rank intact.
        const card = await Promise.race([result, cardsExpired]);
        signal.throwIfAborted();
        if (card === undefined) incomplete = true;
        if (!card) continue;
        const date =
          card.mediaType === 'movie' ? card.releaseDate : card.firstAirDate;
        if (year && date?.slice(0, 4) !== year) continue;
        const key = `${card.mediaType}:${card.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(card);
        scores.push(batch[index].score);
        if (results.length === 15) break;
      }
    }

    if (incomplete && !results.length) return titleSearchUnavailable(res);
    const cards = await attachMediaInfo(results, req.user);
    signal.throwIfAborted();
    if (incomplete) res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      ...(incomplete && { incomplete: true }),
      results: cards.map((card, index) => ({
        ...card,
        matchScore: scores[index],
      })),
    });
  } catch (error) {
    if (signal.aborted) return;
    logger.warn('Unable to retrieve local search suggestions', {
      label: 'Search',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return titleSearchUnavailable(res);
  } finally {
    signal.removeEventListener('abort', stopCardTimer);
    stopCardTimer();
  }
};

searchRoutes.get(
  '/suggestions',
  boundedSearchRead(
    suggestTitles,
    () => suggestionBudget,
    titleSearchUnavailable
  )
);

searchRoutes.get(
  '/',
  boundedSearchRead(
    async (req, res, signal) => {
      const query = ((req.query.query as string | undefined) ?? '').trim();
      if (!query)
        return res
          .status(200)
          .json({ page: 1, totalPages: 1, totalResults: 0, results: [] });
      const providerQuery = query.toLowerCase();
      const searchProvider = findSearchProvider(providerQuery);
      const tmdb = new TheMovieDb({ timeout: titleSearchBudget - 500 });
      const language = (req.query.language as string) ?? req.locale;
      try {
        let results: TmdbSearchMultiResponse;
        if (searchProvider) {
          const [id] = providerQuery.match(
            searchProvider.pattern
          ) as RegExpMatchArray;
          results = await searchProvider.search({ id, language, query, tmdb });
        } else {
          results = await tmdb.searchMulti(
            { query, page: Number(req.query.page) || 1, language },
            signal
          );
        }
        signal.throwIfAborted();
        const media = await Media.getRelatedMedia(
          req.user,
          results.results.map((result) => ({
            tmdbId: result.id,
            mediaType: result.media_type,
          }))
        );
        signal.throwIfAborted();
        return res.status(200).json({
          page: results.page,
          totalPages: results.total_pages,
          totalResults: results.total_results,
          results: mapSearchResults(results.results, media),
        });
      } catch (error) {
        if (signal.aborted) return;
        logger.debug('Unable to retrieve title search results', {
          label: 'Search',
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return titleSearchUnavailable(res);
      }
    },
    () => titleSearchBudget,
    titleSearchUnavailable
  )
);

searchRoutes.get('/keyword', async (req, res, next) => {
  const tmdb = new TheMovieDb();

  try {
    const results = await tmdb.searchKeyword({
      query: req.query.query as string,
      page: Number(req.query.page),
    });

    return res.status(200).json(results);
  } catch (e) {
    logger.debug('Something went wrong retrieving keyword search results', {
      label: 'API',
      errorMessage: e.message,
      query: req.query.query,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve keyword search results.',
    });
  }
});

searchRoutes.get('/company', async (req, res, next) => {
  const tmdb = new TheMovieDb();

  try {
    const results = await tmdb.searchCompany({
      query: req.query.query as string,
      page: Number(req.query.page),
    });

    return res.status(200).json(results);
  } catch (e) {
    logger.debug('Something went wrong retrieving company search results', {
      label: 'API',
      errorMessage: e.message,
      query: req.query.query,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve company search results.',
    });
  }
});

export default searchRoutes;
