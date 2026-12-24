import {
  normalizeTitle,
  prepareTitleSimilarity,
  splitTitleYear,
  titleSimilarity,
} from '@server/lib/searchIndex/ranking';
import type {
  MovieResult,
  PersonResult,
  TvResult,
} from '@server/models/Search';
import type { SearchFilters } from './SearchFilterControl';

export type SearchItem = (MovieResult | TvResult | PersonResult) & {
  matchScore?: number;
};

const titleNames = (item: SearchItem): string[] =>
  (item.mediaType === 'movie'
    ? [item.title, item.originalTitle]
    : item.mediaType === 'tv'
      ? [item.name, item.originalName]
      : [item.name]
  ).map((name) => normalizeTitle(name ?? ''));

// For very short non-Latin titles, one changed character leaves little
// similarity evidence. A same-length full-title match is stronger than a
// partial match elsewhere in a long title, even with a lower raw score.
const compactScriptTitleScore = (query: string, titles: string[]): number => {
  const length = Array.from(query).length;
  if (
    length < 2 ||
    length > 4 ||
    query.includes(' ') ||
    !/[^\p{ASCII}]/u.test(query)
  )
    return 0;
  return Math.max(
    0,
    ...titles.map((title) => {
      return !title.includes(' ') && Array.from(title).length === length
        ? titleSimilarity(query, title)
        : 0;
    })
  );
};

export const matchesFilters = (
  item: SearchItem,
  filters: SearchFilters
): boolean => {
  if (filters.type && item.mediaType !== filters.type) return false;
  if (item.mediaType === 'person')
    return ![
      filters.language,
      filters.yearFrom,
      filters.yearTo,
      filters.rating,
      filters.votes,
      filters.genre,
    ].some(Boolean);
  const year = Number(
    (item.mediaType === 'movie' ? item.releaseDate : item.firstAirDate)?.slice(
      0,
      4
    )
  );
  return (
    (!filters.language || item.originalLanguage === filters.language) &&
    (!filters.genre || item.genreIds?.includes(Number(filters.genre))) &&
    (!filters.yearFrom || (!!year && year >= Number(filters.yearFrom))) &&
    (!filters.yearTo || (!!year && year <= Number(filters.yearTo))) &&
    (!filters.rating || item.voteAverage >= Number(filters.rating)) &&
    (!filters.votes || item.voteCount >= Number(filters.votes))
  );
};

const resultKey = (item: SearchItem) => `${item.mediaType}:${item.id}`;

export const isDirectLookup = (query: string) =>
  /(?:tmdb:|tvdb:)\d+|imdb:(?:tt|nm)\d+|year:\d{4}/i.test(query);

type TitleMatch = {
  item: SearchItem;
  evidence: number;
  rank: number;
};

/** Rank title and alias evidence independently of the description search. */
export const rankTitleResults = (
  query: string,
  regular: SearchItem[],
  approximate: SearchItem[],
  filters: SearchFilters
) => {
  const { title, year } = splitTitleYear(query);
  if (
    year &&
    ((filters.yearFrom && Number(year) < Number(filters.yearFrom)) ||
      (filters.yearTo && Number(year) > Number(filters.yearTo)))
  )
    return [];
  const normalized = normalizeTitle(title);
  const matchTitle = prepareTitleSimilarity(normalized);
  const searchFilters = year
    ? { ...filters, yearFrom: year, yearTo: year }
    : filters;
  const entries = new Map<string, TitleMatch>();
  for (const source of [regular, approximate]) {
    source.forEach((item, position) => {
      if (!matchesFilters(item, searchFilters)) return;
      const key = resultKey(item);
      const existing = entries.get(key);
      const names = titleNames(item);
      const compact = compactScriptTitleScore(normalized, names);
      const similarity = Math.max(0, ...names.map(matchTitle));
      const evidence = Math.max(
        similarity,
        item.matchScore ?? 0,
        compact >= 0.75 ? 0.94 + (compact - 0.75) * 0.2 : 0
      );
      entries.set(key, {
        // The regular result includes current localized TMDB metadata.
        item: existing?.item ?? item,
        rank: (existing?.rank ?? 0) + 1 / (position + 3),
        evidence: Math.max(existing?.evidence ?? 0, evidence),
      });
    });
  }
  return [...entries.values()].sort(
    (a, b) =>
      (b.evidence >= 0.94 ? b.evidence : 0) -
        (a.evidence >= 0.94 ? a.evidence : 0) || b.rank - a.rank
  );
};
