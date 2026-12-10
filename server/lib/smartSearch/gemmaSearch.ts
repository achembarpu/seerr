import {
  gemmaChat,
  gemmaRankingOrder,
  gemmaRankingPrefixes,
  gemmaSlateSize,
} from './gemmaProtocol';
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

export function gemmaSearchEnabled(): boolean {
  return process.env.SEERR_SMART_SEARCH_GEMMA === '1';
}

export async function registerGemmaRankingPrefixes(signal: AbortSignal) {
  if (!gemmaSearchEnabled() || !hostInferenceConfigured()) return;
  const response = await fetch(hostInferenceUrl() + '/v1/chat/prefixes', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + inferenceKey(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefixes: gemmaRankingPrefixes }),
    signal,
  });
  if (!response.ok)
    throw new Error(
      'Inference prefix registration returned HTTP ' + response.status
    );
}

const clean = (text: string) => text.replace(/\s+/gu, ' ').trim();

function modelCard({ document, topics }: SmartMatch): string {
  const labels = [
    isShortFilm(document) ? 'short' : document.mediaType,
    document.year,
    document.originalLanguage,
    document.runtime ? document.runtime + 'm' : undefined,
    document.genreIds
      .map((id) => genreNames[id])
      .filter(Boolean)
      .slice(0, 4)
      .join('/'),
  ];
  return [
    clean(document.title).slice(0, 150),
    labels.filter(Boolean).join(' '),
    clean(document.overview).slice(0, 185),
    clean(
      [...new Set([...(topics ?? []), ...(document.keywords ?? [])])]
        .slice(0, 5)
        .join(', ')
    ).slice(0, 200),
  ]
    .filter(Boolean)
    .join(' | ');
}

export async function rankWithGemma(
  query: string,
  filters: SmartFilters,
  matches: SmartMatch[],
  signal?: AbortSignal
): Promise<SmartMatch[]> {
  const slate = matches.slice(0, gemmaSlateSize);
  if (slate.length < 2) return matches;
  const request = gemmaChat({
    query,
    filters: JSON.stringify(filters),
    cards: slate.map(modelCard),
  });
  try {
    if (!hostInferenceConfigured())
      throw new Error('Native inference is missing');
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
      throw new Error('Native inference returned HTTP ' + response.status);
    const completion = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const order = gemmaRankingOrder(
      JSON.parse(completion.choices?.[0]?.message?.content ?? 'null'),
      slate.length
    );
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
