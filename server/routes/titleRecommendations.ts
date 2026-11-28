import Media from '@server/entity/Media';
import type { User } from '@server/entity/User';
import { explainMatch } from '@server/lib/smartSearch/explanation';
import { recommendationLimit } from '@server/lib/smartSearch/recommendations';
import smartSearch from '@server/lib/smartSearch/service';
import type { SmartMediaType } from '@server/lib/smartSearch/types';
import {
  mediaByIdentity,
  type MovieResult,
  type TvResult,
} from '@server/models/Search';

const pageSize = 20;

/** Use a single local list across pages. The caller handles the TMDB fallback. */
export async function rankedTitlePage(
  type: SmartMediaType,
  id: string,
  page: number,
  language: string | undefined,
  mode: 'similar' | 'related',
  user: User | undefined
) {
  if (!smartSearch.status().enabled || !Number.isSafeInteger(page) || page < 1)
    return undefined;
  const offset = (page - 1) * pageSize;
  const matches = await smartSearch
    .similar(type, id, {}, language, {
      mode,
      indexedOnly: true,
      limit: Math.min(recommendationLimit, offset + pageSize + 1),
    })
    .catch(() => []);
  if (!matches.length) return undefined;

  const results = matches.slice(offset, offset + pageSize).map((match) => ({
    ...(match.document.card as unknown as MovieResult | TvResult),
    matchExplanation: explainMatch(match),
  }));
  const media = mediaByIdentity(
    await Media.getRelatedMedia(
      user,
      results.map(({ mediaType, id }) => ({ mediaType, tmdbId: id })),
      { includeActiveRequest: true }
    )
  );
  return {
    page,
    totalPages: Math.ceil(matches.length / pageSize),
    totalResults: matches.length,
    results: results.map((card) => ({
      ...card,
      mediaInfo: media.get(`${card.mediaType}:${card.id}`),
    })),
  };
}
