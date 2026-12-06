import { LRUCache } from 'lru-cache';
import type { DecisionEngine } from './decisionEngine';
import {
  searchTopic,
  understandSearchQuery,
  type SearchQuery,
} from './queryIntent';
import { documentText, type SmartMatch } from './store';
import type { SmartDocument } from './types';

function titleEvidence(
  document: SmartDocument,
  synopsisLength: number,
  tagCount: number,
  topics: readonly string[] = [],
  plotOnly = false
) {
  const tags = new Set(document.keywords);
  const matching = topics.filter((topic) => tags.has(topic));
  return {
    title: document.title,
    format:
      document.mediaType === 'movie' &&
      document.runtime &&
      document.runtime <= 40
        ? 'short film'
        : document.mediaType,
    summary: Array.from(
      plotOnly
        ? document.overview.replace(/\s+/gu, ' ').trim()
        : documentText(document)
    )
      .slice(0, synopsisLength)
      .join(''),
    tags: [...new Set([...matching, ...tags])].slice(0, tagCount),
  };
}

// Estimate the input size that fits the remaining time. Leave time for the
// worker and template overhead, then trim evidence before dropping titles.
const evidenceSizes = [
  { synopsisLength: 64, tagCount: 3 },
  { synopsisLength: 52, tagCount: 3 },
  { synopsisLength: 40, tagCount: 2 },
  { synopsisLength: 28, tagCount: 2, plotOnly: true },
];

function rankingPrompt(
  query: string,
  matches: SmartMatch[],
  milliseconds: number
) {
  const maximumBytes = (milliseconds - 195) * 4.1;
  for (const { synopsisLength, tagCount, plotOnly } of evidenceSizes) {
    const cards = matches.map(({ document, topics }) =>
      titleEvidence(document, synopsisLength, tagCount, topics, plotOnly)
    );
    const firstFormat = cards[0]?.format;
    const commonFormat = cards.every(({ format }) => format === firstFormat)
      ? firstFormat
      : undefined;
    const state = [
      `Request: ${query}`,
      ...(commonFormat ? [`Format of every title: ${commonFormat}`] : []),
      ...cards.map(
        ({ title, format, summary, tags }, index) =>
          `r${index}: ${title}${commonFormat ? '' : ` (${format})`} | ${summary} | ${tags.join(', ')}`
      ),
    ].join('\n');
    if (Buffer.byteLength(state) <= maximumBytes) return state;
  }
}

/** Query interpretation and reranking share one local decision worker. */
export class CatalogDecisions {
  private readonly requests = new LRUCache<string, SearchQuery>({
    max: 128,
    ttl: 30 * 60 * 1000,
  });

  private readonly fits = new LRUCache<string, number[]>({
    max: 64,
    ttl: 30 * 60 * 1000,
  });

  constructor(
    private readonly engine: Pick<
      DecisionEngine,
      'available' | 'decide' | 'decideWithText' | 'stop'
    > &
      Partial<Pick<DecisionEngine, 'warmUp' | 'needsWarmup'>>
  ) {}

  get available(): boolean {
    return this.engine.available;
  }

  get needsWarmup(): boolean {
    return this.engine.needsWarmup === true;
  }

  async warmUp(signal?: AbortSignal): Promise<void> {
    if (this.available) await this.engine.warmUp?.(signal);
  }

  async describe(
    query: string,
    signal?: AbortSignal,
    locale = 'en'
  ): Promise<SearchQuery | undefined> {
    if (!this.available || signal?.aborted) return undefined;
    const topic = searchTopic(query);
    const key = JSON.stringify([locale, topic]);
    const cached = this.requests.get(key);
    if (cached) return cached;
    try {
      const result = await understandSearchQuery(
        topic,
        this.engine,
        signal,
        locale
      );
      signal?.throwIfAborted();
      this.requests.set(key, result);
      return result;
    } catch {
      return undefined;
    }
  }

  async rerank(
    query: string,
    matches: SmartMatch[],
    signal?: AbortSignal,
    milliseconds = 1_100
  ): Promise<SmartMatch[]> {
    // When the leading match already has a clear catalog advantage, the
    // extra decision tends to add latency without changing useful results.
    if (
      !this.available ||
      matches.length < 2 ||
      matches[0].score - matches[1].score >= 0.03
    )
      return matches;
    try {
      signal?.throwIfAborted();
      const base = matches.slice(0, 16);
      const wider = matches.slice(0, 18);
      const widerPrompt =
        wider.length > base.length
          ? rankingPrompt(query, wider, milliseconds)
          : undefined;
      const shortlist = widerPrompt ? wider : base;
      const state = widerPrompt ?? rankingPrompt(query, base, milliseconds);
      if (!state) return matches;
      let adjustments = this.fits.get(state);
      if (!adjustments) {
        const ids = shortlist.map((_, index) => `r${index}`);
        const { fit } = await this.engine.decide(
          state,
          {
            fit: {
              type: 'choice',
              instructions:
                "Which listed title best fits the viewer's whole request? Use its synopsis and actual tags. Consider tone, plot, genre and format. A single shared word is weak evidence.",
              criteria: Object.fromEntries(ids.map((id) => [id, ''])),
            },
          },
          signal
        );
        signal?.throwIfAborted();
        const scores = ids.map((id) => fit?.probabilities[id]);
        if (
          scores.some(
            (score) => !Number.isFinite(score) || score < 0 || score > 1
          )
        )
          return matches;
        const best = Math.max(...scores);
        if (!best) return matches;
        adjustments = scores.map((score) => 0.12 * Math.sqrt(score / best));
        this.fits.set(state, adjustments);
      }
      const head = shortlist.map((match, index) => ({
        match,
        score: match.score + adjustments[index],
      }));
      head.sort((a, b) => b.score - a.score);
      return [
        ...head.map(({ match }) => match),
        ...matches.slice(shortlist.length),
      ];
    } catch {
      return matches;
    }
  }

  stop(): void {
    this.requests.clear();
    this.fits.clear();
    this.engine.stop();
  }
}
