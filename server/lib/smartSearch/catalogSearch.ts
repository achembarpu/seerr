import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import { directTagBoost, type CatalogTagEvidence } from './catalogTagIndex';
import { searchTopic, type SearchQuery } from './queryIntent';
import { externalRatingEvidence } from './ratingSnapshot';
import {
  catalogTagKey,
  plotSearchWords,
  ratingEvidence,
  searchAudienceBonus,
  type SmartMatch,
  type SmartStore,
} from './store';
import {
  formatGenres,
  type InferredFilterKey,
  type InferredSearchFilters,
  type SmartDocument,
  type SmartFilters,
} from './types';
import { prepareCosine } from './vectors';

export interface SearchInferenceOptions {
  ignoreInferred?: readonly InferredFilterKey[];
  shortFilmsOnly?: boolean;
}

export function catalogSearchQuery(
  request: SearchQuery,
  filters: SmartFilters,
  options: SearchInferenceOptions = {}
) {
  const format = request.format;
  const shortFilmsOnly = options.shortFilmsOnly === true;
  const ignored = new Set(options.ignoreInferred);
  const useFormat =
    !!format &&
    !ignored.has('mediaType') &&
    (shortFilmsOnly
      ? format === 'short'
      : !filters.mediaType || filters.mediaType === format);
  const inferredType =
    useFormat && !shortFilmsOnly && !filters.mediaType ? format : undefined;
  const inferredFilters: InferredSearchFilters = {
    mediaType: inferredType,
    genre:
      filters.genre === undefined && !ignored.has('genre')
        ? request.genreHint
        : undefined,
    originalLanguage:
      !filters.language && !ignored.has('originalLanguage')
        ? request.originalLanguage
        : undefined,
    yearFrom:
      filters.yearFrom === undefined && !ignored.has('yearFrom')
        ? request.yearFrom
        : undefined,
    yearTo:
      filters.yearTo === undefined && !ignored.has('yearTo')
        ? request.yearTo
        : undefined,
  };
  if (
    filters.yearTo !== undefined &&
    inferredFilters.yearFrom !== undefined &&
    filters.yearTo < inferredFilters.yearFrom
  )
    inferredFilters.yearFrom = undefined;
  if (
    filters.yearFrom !== undefined &&
    inferredFilters.yearTo !== undefined &&
    filters.yearFrom > inferredFilters.yearTo
  )
    inferredFilters.yearTo = undefined;

  const wantsShorts = shortFilmsOnly || inferredType === 'short';
  return {
    filters: {
      ...filters,
      mediaType: wantsShorts ? 'movie' : (filters.mediaType ?? inferredType),
      genre: filters.genre ?? inferredFilters.genre,
      language: filters.language ?? inferredFilters.originalLanguage,
      yearFrom: filters.yearFrom ?? inferredFilters.yearFrom,
      yearTo: filters.yearTo ?? inferredFilters.yearTo,
    },
    useFormat,
    inferredFilters,
    wantsShorts,
    genreHint: inferredFilters.genre,
    keywordGenreWording:
      !ignored.has('genre') &&
      (filters.genre ?? inferredFilters.genre) === request.genreHint
        ? request.genreWording
        : undefined,
  };
}

/** Leave out genre wording when the same genre already filters the catalog. */
export function catalogKeywordTopic(topic: string, wording?: string): string {
  if (!wording) return topic;
  const start = topic.indexOf(wording);
  if (start < 0 || start !== topic.lastIndexOf(wording)) return topic;
  const keywords = searchTopic(
    `${topic.slice(0, start)} ${topic.slice(start + wording.length)}`
  );
  return plotSearchWords(keywords).length ? keywords : topic;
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
  intent: ReturnType<typeof catalogSearchQuery>,
  {
    query,
    vector,
    dense,
    lexical,
    tags,
    shortTags,
    tagNeighbors = [],
    scoreCatalogTags,
    remote,
  }: {
    query: string;
    vector?: Buffer;
    dense: SmartMatch[];
    lexical: SmartMatch[];
    tags: SmartMatch[];
    tagNeighbors?: SmartMatch[];
    scoreCatalogTags?: (document: SmartDocument) => CatalogTagEvidence;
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

  const queryTitle = normalizeTitle(query);
  // Whole-title spelling is stronger evidence when the full-text pool is
  // selective. A homonymous title for a common topic gets a smaller bonus.
  const titleWeight = 0.12 / (1 + lexical.length / 20);
  return items
    .flatMap(({ document, methods, similarity, text, tags }) => {
      const short = isShort(
        document,
        new Map(document.keywords?.map((tag) => [catalogTagKey(tag), tag]))
      );
      if (intent.wantsShorts && !short) return [];
      const genre = intent.genreHint;
      const genreFit =
        genre !== undefined &&
        document.genreIds.some(
          (id) => id === genre || formatGenres.get(id)?.includes(genre)
        );
      const tagEvidence = scoreCatalogTags?.(document);
      const tagStrength = tagEvidence?.strength ?? 0;
      const tagScore =
        directTagBoost(tagStrength) +
        (genreFit ? 0.3 * Math.max(0, tagStrength - 0.69) : 0);
      const originalTitle =
        document.card.originalTitle ?? document.card.originalName;
      const titleFit =
        text !== undefined &&
        !!queryTitle &&
        (normalizeTitle(document.title) === queryTitle ||
          (typeof originalTitle === 'string' &&
            normalizeTitle(originalTitle) === queryTitle));
      const audience = searchAudienceBonus(document.voteCount);
      const score =
        (similarity ?? 0) +
        0.055 * (text ?? 0) +
        (titleFit ? titleWeight : 0) +
        0.05 * (tags ?? 0) +
        (genreFit ? 0.1 : 0) +
        tagScore +
        0.065 *
          (ratingEvidence(document) +
            2 * externalRatingEvidence(document.catalogRating)) +
        audience -
        (short && !intent.wantsShorts ? 0.1 : 0);
      return [
        {
          document,
          methods,
          score,
          ...(tagEvidence?.topics.length && { topics: tagEvidence.topics }),
        },
      ];
    })
    .sort((a, b) => b.score - a.score);
}
