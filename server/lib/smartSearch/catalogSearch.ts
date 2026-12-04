import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import { directTagBoost } from './catalogTagIndex';
import type { SearchQuery } from './queryIntent';
import { externalRatingEvidence } from './ratingSnapshot';
import {
  catalogTagKey,
  ratingEvidence,
  searchAudienceBonus,
  type SmartMatch,
  type SmartStore,
} from './store';
import { formatGenres, type SmartDocument, type SmartFilters } from './types';
import { prepareCosine } from './vectors';

export interface SearchInferenceOptions {
  inferMediaType?: boolean;
  inferGenre?: boolean;
  shortFilmsOnly?: boolean;
}

export function catalogSearchQuery(
  request: SearchQuery,
  filters: SmartFilters,
  options: SearchInferenceOptions = {}
) {
  const format = request.format;
  const shortFilmsOnly = options.shortFilmsOnly === true;
  const useFormat =
    !!format &&
    options.inferMediaType !== false &&
    (shortFilmsOnly
      ? format === 'short'
      : !filters.mediaType || filters.mediaType === format);
  const inferredFormat =
    useFormat && !shortFilmsOnly && format !== filters.mediaType
      ? format
      : undefined;
  const wantsShorts = shortFilmsOnly || inferredFormat === 'short';
  return {
    filters: {
      ...filters,
      mediaType: wantsShorts ? 'movie' : (filters.mediaType ?? inferredFormat),
    },
    useFormat,
    inferredFormat,
    wantsShorts,
    shortFilmsOnly,
    genreHint:
      filters.genre === undefined && options.inferGenre !== false
        ? request.genreHint
        : undefined,
  };
}

function isShort(
  document: SmartDocument,
  tags: ReadonlyMap<string, string>
): boolean {
  if (document.mediaType !== 'movie') return false;
  if (typeof document.runtime === 'number' && document.runtime > 0)
    return document.runtime <= 40;
  if (tags.has('shortcompilation')) return false;
  return (
    tags.has('shortfilm') ||
    tags.has('shortfilms') ||
    /^(?:in )?(?:(?:this is )?(?:a|an)|this|the) (?:award-winning |animated |stop[- ]motion |documentary )*short (?:film\b|documentary\b)|^(?:an?|this) (?:animated|stop[- ]motion) short\b/iu.test(
      document.overview.trim()
    )
  );
}

export function exactCatalogTitle(
  query: string,
  document: SmartDocument
): boolean {
  const normalized = normalizeTitle(query);
  return (
    !!normalized &&
    [
      document.title,
      document.card.originalTitle,
      document.card.originalName,
    ].some(
      (title) =>
        typeof title === 'string' && normalizeTitle(title) === normalized
    )
  );
}

const key = (d: SmartDocument) =>
  JSON.stringify([d.source, d.mediaType, d.sourceId]);

type Candidate = {
  document: SmartDocument;
  methods: NonNullable<SmartMatch['methods']>;
  similarity?: number;
  text?: number;
  tags?: number;
};

export async function rankCatalogMatches(
  query: string,
  intent: ReturnType<typeof catalogSearchQuery>,
  {
    vector,
    dense,
    lexical,
    tags,
    shortTags,
    tagNeighbors = [],
    scoreCatalogTags,
    remote,
  }: {
    vector?: Buffer;
    dense: SmartMatch[];
    lexical: SmartMatch[];
    tags: SmartMatch[];
    tagNeighbors?: SmartMatch[];
    scoreCatalogTags?: (document: SmartDocument) => number;
    shortTags: SmartMatch[];
    remote: SmartMatch[];
  },
  store?: SmartStore,
  signal?: AbortSignal
): Promise<SmartMatch[]> {
  const candidates = new Map<string, Candidate>();
  const add = (
    items: SmartMatch[],
    field: 'similarity' | 'text' | 'tags' | undefined,
    method: NonNullable<SmartMatch['methods']>[number]
  ) => {
    items.forEach((item, index) => {
      const id = key(item.document);
      const entry = candidates.get(id) ?? {
        document: item.document,
        methods: [],
      };
      if (field) {
        const score =
          field === 'similarity' ? item.score : 1 / (1 + index / 15);
        entry[field] = Math.max(entry[field] ?? -Infinity, score);
      }
      if (!entry.methods.includes(method)) entry.methods.push(method);
      candidates.set(id, entry);
    });
  };
  add(dense, 'similarity', 'semantic');
  add(lexical, 'text', 'lexical');
  add(tags, 'tags', 'tmdb-keyword');
  add(tagNeighbors, undefined, 'tmdb-keyword');
  add(shortTags, undefined, 'tmdb-keyword');
  add(remote, 'tags', 'tmdb-keyword');
  const items = [...candidates.values()];
  const scoreRemainingVectors = async () => {
    if (!store || !vector) return;
    // Compare text-only and tag-only candidates using the same vector score.
    const groups = new Map<string, Candidate[]>();
    for (const item of items) {
      if (item.similarity !== undefined) continue;
      const { source, mediaType } = item.document;
      const groupKey = JSON.stringify([source, mediaType]);
      const group = groups.get(groupKey) ?? [];
      group.push(item);
      groups.set(groupKey, group);
    }
    const compare = prepareCosine(vector);
    await Promise.all(
      [...groups.values()].map(async (group) => {
        const { source, mediaType } = group[0].document;
        const vectors = await store
          .existing?.(
            source,
            mediaType,
            group.map(({ document }) => document.sourceId)
          )
          .catch(() => undefined);
        for (const item of group) {
          const saved = vectors?.get(item.document.sourceId)?.vector;
          if (saved) item.similarity = compare(saved);
        }
      })
    );
  };
  const documents = items.map(({ document }) => document);
  await Promise.allSettled([
    scoreRemainingVectors(),
    store?.hydrateKeywords?.(documents, signal),
    store?.hydrateRatings?.(documents, signal),
  ]);
  signal?.throwIfAborted();

  return items
    .flatMap(({ document, methods, similarity, text, tags }) => {
      const exact = exactCatalogTitle(query, document);
      const short = isShort(
        document,
        new Map(document.keywords?.map((tag) => [catalogTagKey(tag), tag]))
      );
      if (intent.wantsShorts && !short && (intent.shortFilmsOnly || !exact))
        return [];
      const genre = intent.genreHint;
      const genreFit =
        genre !== undefined &&
        document.genreIds.some(
          (id) => id === genre || formatGenres.get(id)?.includes(genre)
        );
      const tagStrength = scoreCatalogTags?.(document) ?? 0;
      const tagScore =
        directTagBoost(tagStrength) +
        (genreFit ? 0.3 * Math.max(0, tagStrength - 0.69) : 0);
      const score =
        (similarity ?? 0) +
        0.055 * (text ?? 0) +
        0.05 * (tags ?? 0) +
        (genreFit ? 0.1 : 0) +
        tagScore +
        0.065 *
          (ratingEvidence(document) +
            2 * externalRatingEvidence(document.catalogRating)) +
        searchAudienceBonus(document.voteCount) -
        (short && !intent.wantsShorts && !exact ? 0.1 : 0);
      return [{ document, methods, score, exact }];
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score)
    .map(({ document, methods, score }) => ({
      document,
      methods,
      score,
    }));
}
