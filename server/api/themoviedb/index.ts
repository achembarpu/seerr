import ExternalAPI from '@server/api/externalapi';
import type { TvShowProvider } from '@server/api/provider';
import type { CacheStore } from '@server/lib/cache';
import cacheManager from '@server/lib/cache';
import { getSettings } from '@server/lib/settings';
import { sortBy } from 'lodash';
import type {
  TmdbCollection,
  TmdbCompanySearchResponse,
  TmdbExternalIdResponse,
  TmdbGenre,
  TmdbGenresResult,
  TmdbKeyword,
  TmdbKeywordSearchResponse,
  TmdbLanguage,
  TmdbMovieDetails,
  TmdbMovieRequestDetails,
  TmdbMovieSearchDetails,
  TmdbNetwork,
  TmdbPersonCombinedCredits,
  TmdbPersonDetails,
  TmdbProductionCompany,
  TmdbRegion,
  TmdbSearchMovieResponse,
  TmdbSearchMultiResponse,
  TmdbSearchTvResponse,
  TmdbSeasonWithEpisodes,
  TmdbSmartMovieDetails,
  TmdbSmartTvDetails,
  TmdbTvDetails,
  TmdbTvRequestDetails,
  TmdbTvScanDetails,
  TmdbTvSearchDetails,
  TmdbUpcomingMoviesResponse,
  TmdbWatchProviderDetails,
  TmdbWatchProviderRegion,
} from './interfaces';

interface SearchOptions {
  query: string;
  page?: number;
  includeAdult?: boolean;
  language?: string;
}

interface SingleSearchOptions extends SearchOptions {
  year?: number;
}

const CommonSortOptionsIterable = [
  'popularity.desc',
  'popularity.asc',
  'vote_average.desc',
  'vote_average.asc',
  'vote_count.desc',
  'vote_count.asc',
] as const;

export const MovieSortOptionsIterable = [
  ...CommonSortOptionsIterable,
  'release_date.desc',
  'release_date.asc',
  'revenue.desc',
  'revenue.asc',
  'primary_release_date.desc',
  'primary_release_date.asc',
  'original_title.desc',
  'original_title.asc',
] as const;

export const TvSortOptionsIterable = [
  ...CommonSortOptionsIterable,
  'first_air_date.desc',
  'first_air_date.asc',
  'original_name.desc',
  'original_name.asc',
] as const;

export type MovieSortOptions = (typeof MovieSortOptionsIterable)[number];
export type TvSortOptions = (typeof TvSortOptionsIterable)[number];
export type SortOptions = MovieSortOptions | TvSortOptions;

export interface TmdbCertificationResponse {
  certifications: {
    [country: string]: {
      certification: string;
      meaning?: string;
      order?: number;
    }[];
  };
}

interface DiscoverMovieOptions {
  page?: number;
  signal?: AbortSignal;
  includeAdult?: boolean;
  includeVideo?: boolean;
  language?: string;
  primaryReleaseDateGte?: string;
  primaryReleaseDateLte?: string;
  withRuntimeGte?: string;
  withRuntimeLte?: string;
  voteAverageGte?: string;
  voteAverageLte?: string;
  voteCountGte?: string;
  voteCountLte?: string;
  originalLanguage?: string;
  genre?: string;
  studio?: string;
  keywords?: string;
  excludeKeywords?: string;
  sortBy?: MovieSortOptions;
  watchRegion?: string;
  watchProviders?: string;
  certification?: string;
  certificationGte?: string;
  certificationLte?: string;
  certificationCountry?: string;
}

interface DiscoverTvOptions {
  page?: number;
  signal?: AbortSignal;
  language?: string;
  firstAirDateGte?: string;
  firstAirDateLte?: string;
  withRuntimeGte?: string;
  withRuntimeLte?: string;
  voteAverageGte?: string;
  voteAverageLte?: string;
  voteCountGte?: string;
  voteCountLte?: string;
  includeEmptyReleaseDate?: boolean;
  originalLanguage?: string;
  genre?: string;
  network?: number;
  keywords?: string;
  excludeKeywords?: string;
  sortBy?: TvSortOptions;
  watchRegion?: string;
  watchProviders?: string;
  withStatus?: string; // Returning Series: 0 Planned: 1 In Production: 2 Ended: 3 Cancelled: 4 Pilot: 5
  certification?: string;
  certificationGte?: string;
  certificationLte?: string;
  certificationCountry?: string;
}

const TV_DETAILS_TTL = 43200;

const movieDetailsConfig = (language: string) => ({
  params: {
    language,
    append_to_response:
      'credits,external_ids,videos,keywords,release_dates,watch/providers',
    include_video_language: language,
  },
});

// Scan lookups read an entry once and never again.
const SCAN_TTL = 900;

const TV_DETAILS_APPEND_TO_RESPONSE =
  'aggregate_credits,credits,external_ids,keywords,videos,content_ratings,watch/providers';

const REQUEST_APPEND_TO_RESPONSE = 'keywords,external_ids';
const TV_SCAN_APPEND_TO_RESPONSE = REQUEST_APPEND_TO_RESPONSE;

const tvDetailsConfig = (
  language: string | undefined,
  appendToResponse: string,
  includeVideoLanguage?: string
) => ({
  params: {
    language,
    append_to_response: appendToResponse,
    ...(includeVideoLanguage
      ? { include_video_language: includeVideoLanguage }
      : {}),
  },
});

type ExternalIdLookup =
  | {
      externalId: string;
      type: 'imdb';
      language?: string;
    }
  | {
      externalId: number;
      type: 'tvdb';
      language?: string;
    };

// Nothing anywhere reads aggregate_credits.crew or credits.cast.
const stripUnreadTvCredits = <T>(data: T): T => {
  const show = data as {
    aggregate_credits?: { crew?: unknown };
    credits?: { cast?: unknown };
  };

  delete show.aggregate_credits?.crew;
  delete show.credits?.cast;

  return data;
};

class TheMovieDb extends ExternalAPI implements TvShowProvider {
  private scanCache = cacheManager.getCache('tmdbscan').data;
  private locale: string;
  private discoverRegion?: string;
  private originalLanguage?: string;
  constructor({
    discoverRegion,
    originalLanguage,
    timeout,
  }: {
    discoverRegion?: string;
    originalLanguage?: string;
    timeout?: number;
  } = {}) {
    super(
      'https://api.themoviedb.org/3',
      {
        api_key: '431a8708161bcd1f1fbe7536137e61ed',
      },
      {
        nodeCache: cacheManager.getCache('tmdb').data,
        timeout,
        rateLimit: {
          maxRequests: 20,
          maxRPS: 50,
        },
      }
    );
    this.locale = getSettings().main?.locale || 'en';
    this.discoverRegion = discoverRegion;
    this.originalLanguage = originalLanguage;
  }

  public searchMulti = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
  }: SearchOptions): Promise<TmdbSearchMultiResponse> => {
    try {
      const data = await this.get<TmdbSearchMultiResponse>('/search/multi', {
        params: { query, page, include_adult: includeAdult, language },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  public searchMovies = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
  }: SingleSearchOptions): Promise<TmdbSearchMovieResponse> => {
    try {
      const data = await this.get<TmdbSearchMovieResponse>('/search/movie', {
        params: {
          query,
          page,
          include_adult: includeAdult,
          language,
          primary_release_year: year,
        },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  public searchTvShows = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
  }: SingleSearchOptions): Promise<TmdbSearchTvResponse> => {
    try {
      const data = await this.get<TmdbSearchTvResponse>('/search/tv', {
        params: {
          query,
          page,
          include_adult: includeAdult,
          language,
          first_air_date_year: year,
        },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  public getPerson = async ({
    personId,
    language = this.locale,
  }: {
    personId: number;
    language?: string;
  }): Promise<TmdbPersonDetails> => {
    try {
      const data = await this.get<TmdbPersonDetails>(`/person/${personId}`, {
        params: { language },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch person details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getPersonCombinedCredits = async ({
    personId,
    language = this.locale,
  }: {
    personId: number;
    language?: string;
  }): Promise<TmdbPersonCombinedCredits> => {
    try {
      const data = await this.get<TmdbPersonCombinedCredits>(
        `/person/${personId}/combined_credits`,
        {
          params: { language },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch person combined credits: ${e.message}`,
        { cause: e }
      );
    }
  };

  /** Fetch only the fields needed for a search card. */
  public async getMovieSearchDetails({
    movieId,
    language = this.locale,
  }: {
    movieId: number;
    language?: string;
  }): Promise<TmdbMovieSearchDetails> {
    return this.get<TmdbMovieSearchDetails>(
      `/movie/${movieId}`,
      { params: { language } },
      43200
    );
  }

  /** Reuse cached details when available, otherwise fetch the basic response. */
  public async getMovieBasicDetails({
    movieId,
    language = this.locale,
  }: {
    movieId: number;
    language?: string;
  }): Promise<TmdbMovieSearchDetails> {
    return (
      this.getCached<TmdbMovieDetails>(
        `/movie/${movieId}`,
        movieDetailsConfig(language)
      ) ??
      this.getCached<TmdbMovieSearchDetails>(`/movie/${movieId}`, {
        params: { language, append_to_response: REQUEST_APPEND_TO_RESPONSE },
      }) ??
      this.getMovieSearchDetails({ movieId, language })
    );
  }

  /** Load request-rule metadata without credits, trailers or provider data. */
  public async getMovieRequestDetails({
    movieId,
    language = this.locale,
  }: {
    movieId: number;
    language?: string;
  }): Promise<TmdbMovieRequestDetails> {
    return (
      this.getCached<TmdbMovieDetails>(
        `/movie/${movieId}`,
        movieDetailsConfig(language)
      ) ??
      this.get<TmdbMovieRequestDetails>(
        `/movie/${movieId}`,
        {
          params: { language, append_to_response: REQUEST_APPEND_TO_RESPONSE },
        },
        43200
      )
    );
  }

  /** Fetch only the fields needed for a search card. */
  public async getTvSearchDetails({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvSearchDetails> {
    return this.get<TmdbTvSearchDetails>(
      `/tv/${tvId}`,
      { params: { language } },
      TV_DETAILS_TTL
    );
  }

  /** Reuse cached details when available, otherwise fetch the basic response. */
  public async getTvBasicDetails({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvSearchDetails> {
    return (
      this.getCached<TmdbTvDetails>(
        `/tv/${tvId}`,
        tvDetailsConfig(language, TV_DETAILS_APPEND_TO_RESPONSE, language)
      ) ??
      this.getCached<TmdbTvSearchDetails>(
        `/tv/${tvId}`,
        tvDetailsConfig(language, REQUEST_APPEND_TO_RESPONSE)
      ) ??
      this.getTvSearchDetails({ tvId, language })
    );
  }

  /** Load request-rule metadata and seasons without full series details. */
  public async getTvRequestDetails({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvRequestDetails> {
    return (
      this.getCached<TmdbTvDetails>(
        `/tv/${tvId}`,
        tvDetailsConfig(language, TV_DETAILS_APPEND_TO_RESPONSE, language)
      ) ??
      this.getTvShowDetails<TmdbTvRequestDetails>({
        tvId,
        language,
        appendToResponse: REQUEST_APPEND_TO_RESPONSE,
        ttl: TV_DETAILS_TTL,
      })
    );
  }

  /** Keywords determine whether to use the anime or TV metadata provider. */
  public async getTvProviderKeywords({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbKeyword[]> {
    const cached =
      this.getCached<TmdbTvDetails>(
        `/tv/${tvId}`,
        tvDetailsConfig(language, TV_DETAILS_APPEND_TO_RESPONSE, language)
      ) ??
      this.getCached<TmdbTvRequestDetails>(
        `/tv/${tvId}`,
        tvDetailsConfig(language, REQUEST_APPEND_TO_RESPONSE)
      );
    if (cached) return cached.keywords.results;
    const keywords = await this.get<{ results: TmdbKeyword[] }>(
      `/tv/${tvId}/keywords`,
      {},
      TV_DETAILS_TTL
    );
    return keywords.results;
  }

  public getMovie = async ({
    movieId,
    language = this.locale,
  }: {
    movieId: number;
    language?: string;
  }): Promise<TmdbMovieDetails> => {
    try {
      const data = await this.get<TmdbMovieDetails>(
        `/movie/${movieId}`,
        movieDetailsConfig(language),
        43200
      );

      if (
        (!language || !language.startsWith('en')) &&
        !data.videos?.results?.some((video) => video.type === 'Trailer')
      ) {
        try {
          const fallback = await this.get<TmdbMovieDetails>(
            `/movie/${movieId}`,
            {
              params: {
                language,
                append_to_response: 'videos',
                include_video_language: 'en',
              },
            },
            43200
          );

          const localizedVideos = data.videos?.results ?? [];
          const localizedVideoKeys = new Set(
            localizedVideos.map((video) => video.key)
          );
          const englishFallbackTrailers =
            fallback.videos?.results?.filter(
              (video) =>
                video.type === 'Trailer' && !localizedVideoKeys.has(video.key)
            ) ?? [];

          if (englishFallbackTrailers.length > 0) {
            data.videos = {
              ...(data.videos ?? { results: [] }),
              results: [...localizedVideos, ...englishFallbackTrailers],
            };
          }
        } catch {
          // Ignore trailer fallback failures; return the original data.
        }
      }

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie details: ${e.message}`, {
        cause: e,
      });
    }
  };

  // The append list is part of the cache key, so full and narrow entries differ.
  private getTvShowDetails = async <T>({
    tvId,
    language,
    appendToResponse,
    includeVideoLanguage,
    ttl,
    cache,
  }: {
    tvId: number;
    language?: string;
    appendToResponse: string;
    includeVideoLanguage?: string;
    ttl: number;
    cache?: CacheStore;
  }): Promise<T> =>
    this.get<T>(
      `/tv/${tvId}`,
      tvDetailsConfig(language, appendToResponse, includeVideoLanguage),
      ttl,
      { cache, transform: stripUnreadTvCredits }
    );

  public getTvShow = async ({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvDetails> => {
    try {
      const data = await this.getTvShowDetails<TmdbTvDetails>({
        tvId,
        language,
        appendToResponse: TV_DETAILS_APPEND_TO_RESPONSE,
        includeVideoLanguage: language,
        ttl: TV_DETAILS_TTL,
      });

      if (
        (!language || !language.startsWith('en')) &&
        !data.videos?.results?.some((video) => video.type === 'Trailer')
      ) {
        try {
          const fallback = await this.getTvShowDetails<TmdbTvDetails>({
            tvId,
            language,
            appendToResponse: 'videos',
            includeVideoLanguage: 'en',
            ttl: TV_DETAILS_TTL,
          });

          const localizedVideos = data.videos?.results ?? [];
          const localizedVideoKeys = new Set(
            localizedVideos.map((video) => video.key)
          );
          const englishFallbackTrailers =
            fallback.videos?.results?.filter(
              (video) =>
                video.type === 'Trailer' && !localizedVideoKeys.has(video.key)
            ) ?? [];

          if (englishFallbackTrailers.length > 0) {
            data.videos = {
              ...(data.videos ?? { results: [] }),
              results: [...localizedVideos, ...englishFallbackTrailers],
            };
          }
        } catch {
          // Ignore trailer fallback failures; return the original data.
        }
      }

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV show details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getTvShowForScan = async ({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvScanDetails> => {
    try {
      return await this.getTvShowDetails<TmdbTvScanDetails>({
        tvId,
        language,
        appendToResponse: TV_SCAN_APPEND_TO_RESPONSE,
        ttl: SCAN_TTL,
        cache: this.scanCache,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV show scan details: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getTvSeason = async ({
    tvId,
    seasonNumber,
    language,
  }: {
    tvId: number;
    seasonNumber: number;
    language?: string;
  }): Promise<TmdbSeasonWithEpisodes> => {
    try {
      const data = await this.get<TmdbSeasonWithEpisodes>(
        `/tv/${tvId}/season/${seasonNumber}`,
        {
          params: {
            language,
            append_to_response: 'external_ids',
          },
        }
      );

      data.episodes = data.episodes.map((episode) => {
        if (episode.still_path) {
          episode.still_path = `https://image.tmdb.org/t/p/original/${episode.still_path}`;
        }
        return episode;
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV show details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public async getMovieRecommendations({
    movieId,
    page = 1,
    language = this.locale,
    signal,
  }: {
    movieId: number;
    page?: number;
    language?: string;
    signal?: AbortSignal;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/movie/${movieId}/recommendations`,
        {
          signal,
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMovieSimilar({
    movieId,
    page = 1,
    language = this.locale,
    signal,
  }: {
    movieId: number;
    page?: number;
    language?: string;
    signal?: AbortSignal;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/movie/${movieId}/similar`,
        {
          signal,
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMoviesByKeyword({
    keywordId,
    page = 1,
    language = this.locale,
  }: {
    keywordId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/keyword/${keywordId}/movies`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch movies by keyword: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvRecommendations({
    tvId,
    page = 1,
    language = this.locale,
    signal,
  }: {
    tvId: number;
    page?: number;
    language?: string;
    signal?: AbortSignal;
  }): Promise<TmdbSearchTvResponse> {
    try {
      const data = await this.get<TmdbSearchTvResponse>(
        `/tv/${tvId}/recommendations`,
        {
          signal,
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV recommendations: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvSimilar({
    tvId,
    page = 1,
    language = this.locale,
    signal,
  }: {
    tvId: number;
    page?: number;
    language?: string;
    signal?: AbortSignal;
  }): Promise<TmdbSearchTvResponse> {
    try {
      const data = await this.get<TmdbSearchTvResponse>(`/tv/${tvId}/similar`, {
        signal,
        params: {
          page,
          language,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV similar: ${e.message}`, {
        cause: e,
      });
    }
  }

  /** Avoid evicting interactive TMDB cache entries during a catalog scan. */
  public async getSmartDiscover({
    mediaType,
    from,
    to,
    page,
    signal,
  }: {
    mediaType: 'movie' | 'tv';
    from: string;
    to: string;
    page: number;
    signal?: AbortSignal;
  }): Promise<TmdbSearchMovieResponse | TmdbSearchTvResponse> {
    const dateField =
      mediaType === 'movie' ? 'primary_release_date' : 'first_air_date';
    const response = await this.axios.get<
      TmdbSearchMovieResponse | TmdbSearchTvResponse
    >(`/discover/${mediaType}`, {
      signal,
      timeout: 30000,
      params: {
        page,
        language: 'en-US',
        sort_by: 'popularity.desc',
        include_adult: false,
        include_video: false,
        [`${dateField}.gte`]: from,
        [`${dateField}.lte`]: to,
      },
    });
    return response.data;
  }

  public async getSmartMovieDetails(
    id: number,
    language: string,
    signal?: AbortSignal
  ): Promise<TmdbSmartMovieDetails> {
    return (
      await this.axios.get<TmdbSmartMovieDetails>(`/movie/${id}`, {
        signal,
        timeout: 30000,
        params: { language, append_to_response: 'keywords' },
      })
    ).data;
  }

  public async getSmartTvDetails(
    id: number,
    language: string,
    signal?: AbortSignal
  ): Promise<TmdbSmartTvDetails> {
    return (
      await this.axios.get<TmdbSmartTvDetails>(`/tv/${id}`, {
        signal,
        timeout: 30000,
        params: { language, append_to_response: 'keywords' },
      })
    ).data;
  }

  public async getSmartTranslations(
    mediaType: 'movie' | 'tv',
    id: number,
    signal?: AbortSignal
  ): Promise<
    { iso_639_1: string; iso_3166_1: string; data: { overview?: string } }[]
  > {
    const { data } = await this.axios.get<{
      translations: {
        iso_639_1: string;
        iso_3166_1: string;
        data: { overview?: string };
      }[];
    }>(`/${mediaType}/${id}/translations`, { signal, timeout: 30000 });
    return data.translations;
  }

  public async getSmartKeywords(
    mediaType: 'movie' | 'tv',
    id: number,
    signal?: AbortSignal
  ): Promise<TmdbKeyword[] | undefined> {
    const { data } = await this.axios.get<{
      keywords?: TmdbKeyword[];
      results?: TmdbKeyword[];
    }>(`/${mediaType}/${id}/keywords`, { signal, timeout: 30000 });
    return mediaType === 'movie' ? data.keywords : data.results;
  }

  /** IDs changed in a bounded TMDB change-list window. */
  public async getMediaChanges({
    mediaType,
    startDate,
    endDate,
    page,
    signal,
  }: {
    mediaType: 'movie' | 'tv';
    startDate: string;
    endDate: string;
    page: number;
    signal?: AbortSignal;
  }): Promise<{ results: { id: number }[]; total_pages: number }> {
    return this.get(
      `/${mediaType}/changes`,
      {
        signal,
        timeout: 30000,
        params: { start_date: startDate, end_date: endDate, page },
      },
      0
    );
  }

  public getDiscoverMovies = async ({
    sortBy = 'popularity.desc',
    page = 1,
    signal,
    includeAdult = false,
    includeVideo = true,
    language = this.locale,
    primaryReleaseDateGte,
    primaryReleaseDateLte,
    originalLanguage,
    genre,
    studio,
    keywords,
    excludeKeywords,
    withRuntimeGte,
    withRuntimeLte,
    voteAverageGte,
    voteAverageLte,
    voteCountGte,
    voteCountLte,
    watchProviders,
    watchRegion,
    certification,
    certificationGte,
    certificationLte,
    certificationCountry,
  }: DiscoverMovieOptions = {}): Promise<TmdbSearchMovieResponse> => {
    try {
      const defaultFutureDate = new Date(
        Date.now() + 1000 * 60 * 60 * 24 * (365 * 1.5)
      )
        .toISOString()
        .split('T')[0];

      const defaultPastDate = new Date('1900-01-01')
        .toISOString()
        .split('T')[0];

      const data = await this.get<TmdbSearchMovieResponse>('/discover/movie', {
        signal,
        params: {
          sort_by: sortBy,
          page,
          include_adult: includeAdult,
          include_video: includeVideo,
          language,
          region: this.discoverRegion || '',
          with_original_language:
            originalLanguage && originalLanguage !== 'all'
              ? originalLanguage
              : originalLanguage === 'all'
                ? undefined
                : this.originalLanguage,
          // Set our release date values, but check if one is set and not the other,
          // so we can force a past date or a future date. TMDB Requires both values if one is set!
          'primary_release_date.gte':
            !primaryReleaseDateGte && primaryReleaseDateLte
              ? defaultPastDate
              : primaryReleaseDateGte,
          'primary_release_date.lte':
            !primaryReleaseDateLte && primaryReleaseDateGte
              ? defaultFutureDate
              : primaryReleaseDateLte,
          with_genres: genre,
          with_companies: studio,
          with_keywords: keywords,
          without_keywords: excludeKeywords,
          'with_runtime.gte': withRuntimeGte,
          'with_runtime.lte': withRuntimeLte,
          'vote_average.gte': voteAverageGte,
          'vote_average.lte': voteAverageLte,
          'vote_count.gte': voteCountGte,
          'vote_count.lte': voteCountLte,
          watch_region: watchRegion,
          with_watch_providers: watchProviders,
          certification: certification,
          'certification.gte': certificationGte,
          'certification.lte': certificationLte,
          certification_country: certificationCountry,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getDiscoverTv = async ({
    sortBy = 'popularity.desc',
    page = 1,
    signal,
    language = this.locale,
    firstAirDateGte,
    firstAirDateLte,
    includeEmptyReleaseDate = false,
    originalLanguage,
    genre,
    network,
    keywords,
    excludeKeywords,
    withRuntimeGte,
    withRuntimeLte,
    voteAverageGte,
    voteAverageLte,
    voteCountGte,
    voteCountLte,
    watchProviders,
    watchRegion,
    withStatus,
    certification,
    certificationGte,
    certificationLte,
    certificationCountry,
  }: DiscoverTvOptions = {}): Promise<TmdbSearchTvResponse> => {
    try {
      const defaultFutureDate = new Date(
        Date.now() + 1000 * 60 * 60 * 24 * (365 * 1.5)
      )
        .toISOString()
        .split('T')[0];

      const defaultPastDate = new Date('1900-01-01')
        .toISOString()
        .split('T')[0];

      const data = await this.get<TmdbSearchTvResponse>('/discover/tv', {
        signal,
        params: {
          sort_by: sortBy,
          page,
          language,
          region: this.discoverRegion || '',
          // Set our release date values, but check if one is set and not the other,
          // so we can force a past date or a future date. TMDB Requires both values if one is set!
          'first_air_date.gte':
            !firstAirDateGte && firstAirDateLte
              ? defaultPastDate
              : firstAirDateGte,
          'first_air_date.lte':
            !firstAirDateLte && firstAirDateGte
              ? defaultFutureDate
              : firstAirDateLte,
          with_original_language:
            originalLanguage && originalLanguage !== 'all'
              ? originalLanguage
              : originalLanguage === 'all'
                ? undefined
                : this.originalLanguage,
          include_null_first_air_dates: includeEmptyReleaseDate,
          with_genres: genre,
          with_networks: network,
          with_keywords: keywords,
          without_keywords: excludeKeywords,
          'with_runtime.gte': withRuntimeGte,
          'with_runtime.lte': withRuntimeLte,
          'vote_average.gte': voteAverageGte,
          'vote_average.lte': voteAverageLte,
          'vote_count.gte': voteCountGte,
          'vote_count.lte': voteCountLte,
          with_watch_providers: watchProviders,
          watch_region: watchRegion,
          with_status: withStatus,
          certification: certification,
          'certification.gte': certificationGte,
          'certification.lte': certificationLte,
          certification_country: certificationCountry,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover TV: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getUpcomingMovies = async ({
    page = 1,
    language = this.locale,
  }: {
    page: number;
    language: string;
  }): Promise<TmdbUpcomingMoviesResponse> => {
    try {
      const data = await this.get<TmdbUpcomingMoviesResponse>(
        '/movie/upcoming',
        {
          params: {
            page,
            language,
            region: this.discoverRegion,
            originalLanguage: this.originalLanguage,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch upcoming movies: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getAllTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchMultiResponse> => {
    try {
      const data = await this.get<TmdbSearchMultiResponse>(
        `/trending/all/${timeWindow}`,
        {
          params: {
            page,
            language,
            region: this.discoverRegion,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getMovieTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchMovieResponse> => {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/trending/movie/${timeWindow}`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getTvTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchTvResponse> => {
    try {
      const data = await this.get<TmdbSearchTvResponse>(
        `/trending/tv/${timeWindow}`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public async getByExternalId(
    lookup: ExternalIdLookup
  ): Promise<TmdbExternalIdResponse> {
    return this.findByExternalId(lookup);
  }

  public async getByExternalIdForScan(
    lookup: ExternalIdLookup
  ): Promise<TmdbExternalIdResponse> {
    return this.findByExternalId(lookup, this.scanCache, SCAN_TTL);
  }

  // Omitting ttl here silently falls back to DEFAULT_TTL, regardless of tier.
  private async findByExternalId(
    { externalId, type, language = this.locale }: ExternalIdLookup,
    cache?: CacheStore,
    ttl?: number
  ): Promise<TmdbExternalIdResponse> {
    try {
      return await this.get<TmdbExternalIdResponse>(
        `/find/${externalId}`,
        {
          params: {
            external_source: type === 'imdb' ? 'imdb_id' : 'tvdb_id',
            language,
          },
        },
        ttl,
        { cache }
      );
    } catch (e) {
      throw new Error(`[TMDB] Failed to find by external ID: ${e.message}`, {
        cause: e,
      });
    }
  }

  // A /find hit can be stale, so confirm the matched id still exists.
  public async resolveImdbIdForScan({
    imdbId,
  }: {
    imdbId: string;
  }): Promise<number> {
    try {
      const extResponse = await this.findByExternalId(
        { externalId: imdbId, type: 'imdb' },
        this.scanCache,
        SCAN_TTL
      );

      if (extResponse.movie_results[0]) {
        return await this.assertMovieExistsForScan(
          extResponse.movie_results[0].id
        );
      }

      if (extResponse.tv_results[0]) {
        const tvShow = await this.getTvShowForScan({
          tvId: extResponse.tv_results[0].id,
        });

        return tvShow.id;
      }

      throw new Error(`No movie or show returned from API for ID ${imdbId}`);
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to find media using external IMDb ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  private async assertMovieExistsForScan(movieId: number): Promise<number> {
    const data = await this.get<{ id: number }>(
      `/movie/${movieId}`,
      {},
      SCAN_TTL,
      { cache: this.scanCache }
    );

    return data.id;
  }

  private async resolveTvdbId(
    tvdbId: number,
    cache?: CacheStore,
    ttl?: number
  ): Promise<number> {
    const extResponse = await this.findByExternalId(
      { externalId: tvdbId, type: 'tvdb' },
      cache,
      ttl
    );

    if (!extResponse.tv_results[0]) {
      throw new Error(`No show returned from API for ID ${tvdbId}`);
    }

    return extResponse.tv_results[0].id;
  }

  public async getShowByTvdbId({
    tvdbId,
    language = this.locale,
  }: {
    tvdbId: number;
    language?: string;
  }): Promise<TmdbTvDetails> {
    try {
      return await this.getTvShow({
        tvId: await this.resolveTvdbId(tvdbId),
        language,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to get TV show using the external TVDB ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getShowByTvdbIdForScan({
    tvdbId,
    language = this.locale,
  }: {
    tvdbId: number;
    language?: string;
  }): Promise<TmdbTvScanDetails> {
    try {
      return await this.getTvShowForScan({
        tvId: await this.resolveTvdbId(tvdbId, this.scanCache, SCAN_TTL),
        language,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to get TV show using the external TVDB ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getCollection({
    collectionId,
    language = this.locale,
  }: {
    collectionId: number;
    language?: string;
  }): Promise<TmdbCollection> {
    try {
      const data = await this.get<TmdbCollection>(
        `/collection/${collectionId}`,
        {
          params: {
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch collection: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getRegions(): Promise<TmdbRegion[]> {
    try {
      const data = await this.get<TmdbRegion[]>(
        '/configuration/countries',
        {},
        86400 // 24 hours
      );

      const regions = sortBy(data, 'english_name');

      return regions;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch countries: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getLanguages(): Promise<TmdbLanguage[]> {
    try {
      const data = await this.get<TmdbLanguage[]>(
        '/configuration/languages',
        {},
        86400 // 24 hours
      );

      const languages = sortBy(data, 'english_name');

      return languages;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch langauges: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getStudio(studioId: number): Promise<TmdbProductionCompany> {
    try {
      const data = await this.get<TmdbProductionCompany>(
        `/company/${studioId}`
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie studio: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getNetwork(networkId: number): Promise<TmdbNetwork> {
    try {
      const data = await this.get<TmdbNetwork>(`/network/${networkId}`);

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV network: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMovieGenres({
    language = this.locale,
  }: {
    language?: string;
  } = {}): Promise<TmdbGenre[]> {
    try {
      const data = await this.get<TmdbGenresResult>(
        '/genre/movie/list',
        {
          params: {
            language,
          },
        },
        86400 // 24 hours
      );

      if (
        !language.startsWith('en') &&
        data.genres.some((genre) => !genre.name)
      ) {
        const englishData = await this.get<TmdbGenresResult>(
          '/genre/movie/list',
          {
            params: {
              language: 'en',
            },
          },
          86400 // 24 hours
        );

        data.genres
          .filter((genre) => !genre.name)
          .forEach((genre) => {
            genre.name =
              englishData.genres.find(
                (englishGenre) => englishGenre.id === genre.id
              )?.name ?? '';
          });
      }

      const movieGenres = sortBy(
        data.genres.filter((genre) => genre.name),
        'name'
      );

      return movieGenres;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie genres: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getTvGenres({
    language = this.locale,
  }: {
    language?: string;
  } = {}): Promise<TmdbGenre[]> {
    try {
      const data = await this.get<TmdbGenresResult>(
        '/genre/tv/list',
        {
          params: {
            language,
          },
        },
        86400 // 24 hours
      );

      if (
        !language.startsWith('en') &&
        data.genres.some((genre) => !genre.name)
      ) {
        const englishData = await this.get<TmdbGenresResult>(
          '/genre/tv/list',
          {
            params: {
              language: 'en',
            },
          },
          86400 // 24 hours
        );

        data.genres
          .filter((genre) => !genre.name)
          .forEach((genre) => {
            genre.name =
              englishData.genres.find(
                (englishGenre) => englishGenre.id === genre.id
              )?.name ?? '';
          });
      }

      const tvGenres = sortBy(
        data.genres.filter((genre) => genre.name),
        'name'
      );

      return tvGenres;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV genres: ${e.message}`, {
        cause: e,
      });
    }
  }

  public getMovieCertifications =
    async (): Promise<TmdbCertificationResponse> => {
      try {
        const data = await this.get<TmdbCertificationResponse>(
          '/certification/movie/list',
          {},
          604800 // 7 days
        );

        return data;
      } catch (e) {
        throw new Error(`[TMDB] Failed to fetch movie certifications: ${e}`, {
          cause: e,
        });
      }
    };

  public getTvCertifications = async (): Promise<TmdbCertificationResponse> => {
    try {
      const data = await this.get<TmdbCertificationResponse>(
        '/certification/tv/list',
        {},
        604800 // 7 days
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV certifications: ${e.message}`,
        { cause: e }
      );
    }
  };

  public async getKeywordDetails({
    keywordId,
  }: {
    keywordId: number;
  }): Promise<TmdbKeyword | null> {
    try {
      const data = await this.get<TmdbKeyword>(
        `/keyword/${keywordId}`,
        undefined,
        604800 // 7 days
      );

      return data;
    } catch (e) {
      if (e.response?.status === 404) {
        return null;
      }
      throw new Error(`[TMDB] Failed to fetch keyword: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async searchKeyword({
    query,
    page = 1,
    signal,
  }: {
    query: string;
    page?: number;
    signal?: AbortSignal;
  }): Promise<TmdbKeywordSearchResponse> {
    try {
      const data = await this.get<TmdbKeywordSearchResponse>(
        '/search/keyword',
        {
          signal,
          params: {
            query,
            page,
          },
        },
        86400 // 24 hours
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to search keyword: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async searchCompany({
    query,
    page = 1,
  }: {
    query: string;
    page?: number;
  }): Promise<TmdbCompanySearchResponse> {
    try {
      const data = await this.get<TmdbCompanySearchResponse>(
        '/search/company',
        {
          params: {
            query,
            page,
          },
        },
        86400 // 24 hours
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to search companies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getAvailableWatchProviderRegions({
    language,
  }: {
    language?: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderRegion[] }>(
        '/watch/providers/regions',
        {
          params: {
            language: language ?? this.originalLanguage,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch available watch regions: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getMovieWatchProviders({
    language,
    watchRegion,
  }: {
    language?: string;
    watchRegion: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderDetails[] }>(
        '/watch/providers/movie',
        {
          params: {
            language: language ?? this.originalLanguage,
            watch_region: watchRegion,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch movie watch providers: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvWatchProviders({
    language,
    watchRegion,
  }: {
    language?: string;
    watchRegion: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderDetails[] }>(
        '/watch/providers/tv',
        {
          params: {
            language: language ?? this.originalLanguage,
            watch_region: watchRegion,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV watch providers: ${e.message}`,
        { cause: e }
      );
    }
  }
}

export default TheMovieDb;
