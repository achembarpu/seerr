import { LRUCache } from 'lru-cache';
import type { DecisionEngine } from './decisionEngine';
import {
  searchTopic,
  understandSearchQuery,
  type SearchQuery,
} from './queryIntent';
import { documentText, isShortFilm, type SmartMatch } from './store';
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
    format: isShortFilm(document) ? 'short film' : document.mediaType,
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
  { synopsisLength: 40, tagCount: 2 },
  { synopsisLength: 28, tagCount: 2, plotOnly: true },
];

const compactEvidenceSizes = [
  { synopsisLength: 12, tagCount: 2, plotOnly: true },
  { synopsisLength: 0, tagCount: 2, plotOnly: true },
  { synopsisLength: 0, tagCount: 1, plotOnly: true },
];

function rankingPrompt(
  query: string,
  matches: SmartMatch[],
  milliseconds: number
) {
  const maximumBytes = (milliseconds - 195) * 4.1;
  // A shared genre can be relevant to the request even when it cannot
  // distinguish these titles. Preserve the full evidence for those slates.
  const compactFields =
    milliseconds > 650 &&
    matches.some(({ document }) => document.genreIds.length > 0) &&
    !matches[0].document.genreIds.some((genre) =>
      matches.every(({ document }) => document.genreIds.includes(genre))
    );
  for (const { synopsisLength, tagCount, plotOnly } of [
    ...evidenceSizes,
    ...compactEvidenceSizes,
  ]) {
    const compact = synopsisLength <= 12;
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
      ...cards.map(({ title, format, summary, tags }, index) => {
        const label = `r${index}: ${title}${commonFormat ? '' : ` (${format})`}`;
        if (compact)
          return `${label}|${[summary, tags.join(', ')].filter(Boolean).join('|')}`;
        if (compactFields)
          return `${label}|${summary.replace(/^Genres: /u, '').replace(/\. $/u, '')}|${tags.join(', ')}`;
        return `${label}${summary ? ` | ${summary}` : ''} | ${tags.join(', ')}`;
      }),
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
      const sizes = new Set(
        [18, 16, 12, 10, 8, 6].map((size) => Math.min(size, matches.length))
      );
      let shortlist: SmartMatch[] = [];
      let state: string | undefined;
      for (const size of sizes) {
        shortlist = matches.slice(0, size);
        state = rankingPrompt(query, shortlist, milliseconds);
        if (state) break;
      }
      if (!state) return matches;
      const instructions =
        milliseconds <= 370
          ? 'Which title best matches the complete request? Consider tone, story, genre, format and verified tags.'
          : "Which listed title best fits the viewer's whole request? Use its synopsis and actual tags. Consider tone, plot, genre and format. A single shared word is weak evidence.";
      const cacheKey = `${instructions}\n${state}`;
      let adjustments = this.fits.get(cacheKey);
      if (!adjustments) {
        const ids = shortlist.map((_, index) => `r${index}`);
        const { fit } = await this.engine.decide(
          state,
          {
            fit: {
              type: 'choice',
              instructions,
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
        this.fits.set(cacheKey, adjustments);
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
