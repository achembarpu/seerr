import { gemmaChat, gemmaRankingOrder, gemmaSlateSize } from './gemmaProtocol';
import {
  hostInferenceConfigured,
  hostInferenceUrl,
  inferenceKey,
} from './hostInference';
import { isShortFilm, type SmartMatch } from './store';
import type { SmartFilters } from './types';

const genreNames: Record<number, string> = {
  12: 'adventure',
  14: 'fantasy',
  16: 'animation',
  18: 'drama',
  27: 'horror',
  28: 'action',
  35: 'comedy',
  36: 'history',
  37: 'western',
  53: 'thriller',
  80: 'crime',
  99: 'documentary',
  878: 'science fiction',
  9648: 'mystery',
  10402: 'music',
  10749: 'romance',
  10751: 'family',
  10752: 'war',
  10759: 'action adventure',
  10765: 'science fiction fantasy',
  10768: 'war politics',
};

export class SmartRankingUnavailable extends Error {}

export const gemmaSearchBudgetMs = 30_000;

export function gemmaSearchEnabled(): boolean {
  return process.env.SEERR_SMART_SEARCH_GEMMA === '1';
}

const clean = (text: string) => text.replace(/\s+/gu, ' ').trim();
const synopsisLimit = 103;
const synopsisWords = 9;
const evidenceWord = /\p{L}{4,}/gu;
const commonSearchWords = new Set(
  'with about a an of in where the include through want that after this what movies shows films series movie film show are feature for time during from television really genre'.split(
    ' '
  )
);

function evidenceTerms(text: string): Set<string> {
  const words = text.toLowerCase().match(evidenceWord) ?? [];
  return new Set(words.filter((word) => !commonSearchWords.has(word)));
}

function termOverlap(text: string, queryTerms: ReadonlySet<string>): number {
  return [...evidenceTerms(text)].filter((word) => queryTerms.has(word)).length;
}

function synopsisExcerpt(
  overview: string,
  queryTerms: ReadonlySet<string>
): string {
  const synopsis = clean(overview).slice(0, 185);
  const words = synopsis.split(' ');
  if (synopsis.length <= synopsisLimit && words.length <= synopsisWords)
    return synopsis;
  const lengths = words.map((word) => Math.min(word.length, synopsisLimit));
  const matches = words.map((word) =>
    (
      word.slice(0, synopsisLimit).toLowerCase().match(evidenceWord) ?? []
    ).filter((term) => queryTerms.has(term))
  );
  const counts = new Map<string, number>();
  let end = 0;
  let length = 0;
  let bestStart = 0;
  let bestEnd = 1;
  let bestOverlap = -1;
  for (let start = 0; start < words.length; start++) {
    while (end < words.length && end - start < synopsisWords) {
      const nextLength = length + Number(end > start) + lengths[end];
      if (nextLength > synopsisLimit) break;
      length = nextLength;
      for (const term of matches[end]) {
        counts.set(term, (counts.get(term) ?? 0) + 1);
      }
      end++;
    }
    if (counts.size > bestOverlap) {
      bestStart = start;
      bestEnd = end;
      bestOverlap = counts.size;
    }
    length -= lengths[start] + Number(end > start + 1);
    for (const term of matches[start]) {
      const remaining = counts.get(term)! - 1;
      if (remaining === 0) counts.delete(term);
      else counts.set(term, remaining);
    }
  }
  return words.slice(bestStart, bestEnd).join(' ').slice(0, synopsisLimit);
}

function modelCard(
  { document, topics }: SmartMatch,
  queryTerms: ReadonlySet<string>,
  includeYear: boolean,
  includeRuntime: boolean
): string {
  const labels = [
    isShortFilm(document) ? 'short' : document.mediaType,
    includeYear ? document.year : undefined,
    document.originalLanguage,
    includeRuntime && document.runtime ? document.runtime + 'm' : undefined,
    document.genreIds
      .map((id) => genreNames[id])
      .filter(Boolean)
      .slice(0, 4)
      .join('/'),
  ];
  const tags = clean(
    [...new Set([...(topics ?? []), ...(document.keywords ?? [])])]
      .slice(0, 5)
      .join(', ')
  )
    .slice(0, 200)
    .split(', ')
    .map((text) => ({ text, matches: termOverlap(text, queryTerms) > 0 }))
    .sort((a, b) => Number(b.matches) - Number(a.matches))
    .slice(0, 3)
    .map(({ text }) => text)
    .join(', ');
  return [
    clean(document.title).slice(0, 150),
    labels.filter(Boolean).join(' '),
    synopsisExcerpt(document.overview, queryTerms),
    tags,
  ]
    .filter(Boolean)
    .join(' | ');
}

async function requestRanking(
  request: ReturnType<typeof gemmaChat>,
  size: number,
  signal?: AbortSignal
): Promise<number[]> {
  if (!hostInferenceConfigured()) throw new Error('Host inference is missing');
  const response = await fetch(hostInferenceUrl() + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + inferenceKey(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok)
    throw new Error('Host inference returned HTTP ' + response.status);
  const completion = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return gemmaRankingOrder(
    JSON.parse(completion.choices?.[0]?.message?.content ?? 'null'),
    size
  );
}

export async function rankWithGemma(
  query: string,
  filters: SmartFilters,
  matches: SmartMatch[],
  signal?: AbortSignal
): Promise<SmartMatch[]> {
  const slate = matches.slice(0, gemmaSlateSize);
  if (slate.length < 2) return matches;
  const queryTerms = evidenceTerms(query);
  const includeYear =
    filters.yearFrom !== undefined ||
    filters.yearTo !== undefined ||
    /\b(?:\d{4}|\d{2}s|century|decade|recent|classics?|older|newest|latest)\b/iu.test(
      query
    );
  const includeRuntime =
    /\b(?:shorts?|shorter|long(?:er)?|runtime|minutes?|hours?|feature(?:s|[- ]length)?)\b/iu.test(
      query
    );
  const request = gemmaChat({
    query,
    filters: JSON.stringify(filters),
    cards: slate.map((match) =>
      modelCard(match, queryTerms, includeYear, includeRuntime)
    ),
  });
  try {
    const order = await requestRanking(request, slate.length, signal);
    const votes = new Map(
      order.map((index, rank) => [slate[index], (5 - rank) * 0.024])
    );
    const vote = (match: SmartMatch) => match.score + (votes.get(match) ?? 0);
    slate.sort((a, b) => vote(b) - vote(a));
    return slate.concat(matches.slice(slate.length));
  } catch (error) {
    signal?.throwIfAborted();
    throw new SmartRankingUnavailable('Gemma reranking failed', {
      cause: error,
    });
  }
}
