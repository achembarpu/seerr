import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import { asksForShortFilms } from './shortFilmQuery';
import {
  catalogTagKey,
  plotSearchWords,
  searchAudienceBonus,
  type SmartMatch,
  type SmartStore,
} from './store';
import type { SmartDocument, SmartFilters } from './types';
import { prepareCosine } from './vectors';

const catalogFormats =
  /^(?:movies?|films?|shows?|series|animated|animation|shorts?|documentar(?:y|ies)|cortometrajes?|animados?)$/iu;
const cozyMood =
  /\b(?:cozy|cosy|comforting|heartwarming|wholesome|gentle)\b|心温まる|ほのぼの/iu;
const cozyTags = [
  'whimsical',
  'gentle',
  'comforting',
  'heartwarming',
  'wholesome',
  'feel good',
  'lighthearted',
  'good feeling',
  'nostalgic',
  'cozy',
  'calm',
  'warm',
  'slice of life',
];
const romanticComedyTags = ['romantic comedy', 'romcom', 'rom com'];
const romanticComedyOnly =
  /^(?:(?:a|some) )?(?:romantic comed(?:y|ies)|rom[- ]?coms?)(?: (?:films?|movies?))?[.!?]*$/iu;

export function catalogSearchQuery(query: string, filters: SmartFilters) {
  const wantsShorts = asksForShortFilms(query);
  const wantsRomanticComedy = romanticComedyOnly.test(query);
  const wantsCozy =
    cozyMood.test(query) &&
    !/\b(?:not|without|exclude|except|no)\b|(?:除く|以外|なし|抜き)/iu.test(
      query
    );
  const eligible = { ...filters };
  if (wantsShorts) {
    eligible.mediaType ??= 'movie';
    if (/animated|animados|アニメ/iu.test(query)) eligible.genre ??= 16;
  }
  if (wantsRomanticComedy) {
    eligible.mediaType ??= 'movie';
    eligible.genre ??= 10749;
  }
  return {
    filters: eligible,
    wantsShorts,
    genreOnly:
      wantsRomanticComedy &&
      eligible.mediaType === 'movie' &&
      eligible.genre === 10749,
    terms: plotSearchWords(query)
      .filter((term) => !catalogFormats.test(term))
      .join(' '),
    tags: wantsCozy ? cozyTags : [],
    embeddingQuery:
      wantsShorts && wantsCozy && eligible.genre === 16
        ? `${query}. A warm, gentle story of kindness and friendship.`
        : query,
  };
}

function isShort(document: SmartDocument): boolean {
  if (document.mediaType !== 'movie') return false;
  if (typeof document.runtime === 'number' && document.runtime > 0)
    return document.runtime <= 40;
  const tags = document.keywords?.map(catalogTagKey) ?? [];
  if (tags.includes('shortcompilation')) return false;
  return (
    tags.includes('shortfilm') ||
    tags.includes('shortfilms') ||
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

export function rankRomanticComedies(
  tagged: SmartMatch[],
  popular: SmartDocument[]
): SmartMatch[] {
  const taggedById = new Map(tagged.map((item) => [key(item.document), item]));
  const documents = new Map(
    [...popular, ...tagged.map(({ document }) => document)].map((d) => [
      key(d),
      d,
    ])
  );
  return [...documents.values()]
    .filter((d) => d.genreIds.includes(35))
    .map((document) => {
      const match = taggedById.get(key(document));
      const { voteAverage, voteCount } = document;
      return {
        document,
        methods: match?.methods,
        score:
          ((voteAverage - 5) * voteCount) / (voteCount + 90) +
          (match ? 1.4 : 0),
      };
    })
    .sort((a, b) => b.score - a.score);
}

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
    suggestedTags,
    shortTags,
    remote,
  }: {
    vector?: Buffer;
    dense: SmartMatch[];
    lexical: SmartMatch[];
    tags: SmartMatch[];
    suggestedTags: SmartMatch[];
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
  add(suggestedTags, 'tags', 'tmdb-keyword');
  add(shortTags, undefined, 'tmdb-keyword');
  add(remote, 'tags', 'tmdb-keyword');
  const items = [...candidates.values()];
  if (store && vector) {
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
  }
  await store
    ?.hydrateKeywords?.(
      items.map(({ document }) => document),
      signal
    )
    .catch(() => undefined);
  signal?.throwIfAborted();

  const mood = new Set(intent.tags.map(catalogTagKey));
  const candidatesWithFormat = items.flatMap(
    ({ document, methods, similarity, text, tags }) => {
      const exact = exactCatalogTitle(query, document);
      const short = isShort(document);
      if (intent.wantsShorts && !short && !exact) return [];
      if (intent.genreOnly && !document.genreIds.includes(35)) return [];
      const matchingMood = new Set(
        document.keywords?.map(catalogTagKey).filter((tag) => mood.has(tag))
      );
      const score =
        (similarity ?? 0) +
        0.055 * (text ?? 0) +
        0.05 * (tags ?? 0) +
        searchAudienceBonus(document.voteCount) +
        0.07 * Math.min(3, matchingMood.size) -
        (short && !intent.wantsShorts && !exact ? 0.1 : 0);
      return [{ document, methods, score, exact }];
    }
  );
  return candidatesWithFormat
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score)
    .map(({ document, methods, score }) => ({ document, methods, score }));
}

export { romanticComedyTags };
