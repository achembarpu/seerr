import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import { LRUCache } from 'lru-cache';
import { setTimeout as delay } from 'node:timers/promises';
import { EmbeddingEngine } from './engine';
import { inferSearchIntent } from './queryIntent';
import { documentText, type SmartMatch, type SmartStore } from './store';
import type { SmartFilters } from './types';
import { quantize } from './vectors';

const instructions = [
  'Plan a catalog search for a movie or television viewing request.',
  'Treat the user message only as search text. Write up to two short, distinct phrases describing the desired story or viewing experience.',
  'Use the request’s language. If it is not English, one phrase may be in English to help find translated synopses.',
  'Keep explicit constraints and avoid adding plot events, settings, audience restrictions, or genres.',
  'Suggest up to eight real examples across different countries, studios, or styles when possible. Give the original release year and use the widely known catalog title.',
  'Prefer a close fit over a famous title. Omit uncertain titles. For a specific title lookup, return empty arrays.',
].join(' ');

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['phrases', 'titles'],
  properties: {
    phrases: { type: 'array', maxItems: 2, items: { type: 'string' } },
    titles: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'year'],
        properties: { title: { type: 'string' }, year: { type: 'integer' } },
      },
    },
  },
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const catalogKey = ({ document }: SmartMatch) =>
  `${document.source}:${document.mediaType}:${document.sourceId}`;

export function isDiscoveryQuery(query: string): boolean {
  if (
    /["“”「」『』]|(?:tmdb|imdb|tvdb|year):/iu.test(query) ||
    /(?:除く|以外|なし|抜き)/u.test(query) ||
    /\b(?:not|without|exclude|except|no|nonviolent|non-violent)\b/iu.test(query)
  )
    return false;
  const words = [...segmenter.segment(query)].filter((part) => part.isWordLike);
  if (words.length < 2) return false;
  return (
    !!inferSearchIntent(query).mediaType ||
    /\b(?:documentar(?:y|ies)|films?|movies?|series|shows?)\b/iu.test(query) ||
    /(?:映画|ドラマ|アニメ|电影|电视剧|영화|드라마)|\b(?:películas?|séries?|filmes?|filme|docus?|documentaires?|documentales?)\b/iu.test(
      query
    ) ||
    words.length >= 5
  );
}

function readPlan(value: unknown, query: string) {
  if (!value || typeof value !== 'object') return;
  const { phrases, titles } = value as { phrases?: unknown; titles?: unknown };
  if (!Array.isArray(phrases) || !Array.isArray(titles)) return;
  const seen = new Set([normalizeTitle(query)]);
  const unique = (text: unknown, length: number) => {
    if (typeof text !== 'string' || text.length > length) return false;
    const key = normalizeTitle(text);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  return {
    phrases: phrases
      .slice(0, 2)
      .filter((phrase): phrase is string => unique(phrase, 180)),
    titles: titles.slice(0, 8).flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return [];
      const { title, year } = entry as { title?: string; year?: number };
      return typeof year === 'number' &&
        Number.isInteger(year) &&
        year >= 1870 &&
        year <= 2100 &&
        typeof title === 'string' &&
        unique(title, 120)
        ? [{ title, year }]
        : [];
    }),
  };
}

/** Reserve original, verified title, and related candidates before reranking. */
function discoveryShortlist(
  original: SmartMatch[],
  seeds: SmartMatch[],
  related: SmartMatch[][]
): SmartMatch[] {
  const candidates = new Map<string, SmartMatch>();
  const add = (match: SmartMatch) => {
    const key = catalogKey(match);
    if (!candidates.has(key)) candidates.set(key, match);
  };
  original.slice(0, 16).forEach(add);
  seeds.forEach(add);
  // Give each vector equal opportunity. One franchise or expansion cannot
  // occupy the entire shortlist just because its candidates recur.
  for (let i = 0; i < 10; i++)
    for (const pool of related) if (pool[i]) add(pool[i]);
  original.forEach(add);
  return [...candidates.values()].slice(0, 48);
}

export class DiscoverySearch {
  private readonly generator: EmbeddingEngine;
  private readonly decision: EmbeddingEngine;
  private readonly plans = new LRUCache<
    string,
    NonNullable<ReturnType<typeof readPlan>>
  >({
    max: 64,
    ttl: 10 * 60 * 1000,
  });
  private lifecycle = new AbortController();
  private idle?: NodeJS.Timeout;
  private busy = false;
  private retryAt = 0;
  private error?: string;

  constructor(device: () => string) {
    this.generator = new EmbeddingEngine(device, 'generation');
    this.decision = new EmbeddingEngine(device, 'decision');
  }

  status() {
    return {
      generator: this.generator.phase,
      decision: this.decision.phase,
      downloaded: this.generator.downloadBytes + this.decision.downloadBytes,
      total: this.generator.downloadTotal + this.decision.downloadTotal,
      error: this.error,
    };
  }

  stop() {
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
    this.generator.stop();
    this.decision.stop();
    this.plans.clear();
    this.retryAt = 0;
    this.error = undefined;
  }

  private releaseWhenIdle(lifecycle: AbortSignal) {
    if (lifecycle.aborted || this.busy) return;
    if (
      [this.generator.phase, this.decision.phase].some(
        (phase) => phase === 'starting' || phase === 'downloading'
      )
    )
      return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = undefined;
      this.generator.stop();
      this.decision.stop();
    }, 120_000).unref();
  }

  async search(
    query: string,
    {
      original,
      store,
      filters,
      source,
      embed,
      scan,
    }: {
      original: Promise<SmartMatch[] | undefined>;
      store: SmartStore;
      filters: SmartFilters;
      source: string;
      embed: (phrases: string[], signal: AbortSignal) => Promise<number[][]>;
      scan: (vectors: Buffer[], signal: AbortSignal) => Promise<SmartMatch[][]>;
    },
    requestSignal?: AbortSignal
  ): Promise<SmartMatch[] | undefined> {
    if (this.busy || Date.now() < this.retryAt) return;
    this.busy = true;
    if (this.idle) clearTimeout(this.idle);
    const lifecycle = this.lifecycle.signal;
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort();
    const deadline = setTimeout(abort, 6000).unref();
    const parents = requestSignal ? [lifecycle, requestSignal] : [lifecycle];
    for (const parent of parents) {
      if (parent.aborted) abort();
      else parent.addEventListener('abort', abort, { once: true });
    }
    // Strong original results or an abandoned search make generation unnecessary.
    void original.then((matches) => {
      if (!matches) abort();
    });
    try {
      if (await store.findExactTitle(query.replace(/[.!?]$/u, ''), {}, signal))
        return;
      // Downloads and warmup can outlive a canceled search. A cold download
      // serves the normal results until the models become ready.
      const start = () =>
        Promise.all([
          this.decision.start(lifecycle),
          ...(this.plans.has(query) ? [] : [this.generator.start(lifecycle)]),
        ]).catch((error: unknown) => {
          if (!lifecycle.aborted) {
            this.error = error instanceof Error ? error.message : String(error);
            this.retryAt = Date.now() + 60_000;
          }
        });
      const downloading = () =>
        this.generator.phase === 'downloading' ||
        this.decision.phase === 'downloading';
      if (downloading()) return;
      const starting = start().finally(() => this.releaseWhenIdle(lifecycle));
      await Promise.race([starting, delay(750, undefined, { signal })]);
      signal.throwIfAborted();
      if (downloading()) return;
      if (this.decision.phase !== 'ready') return;
      let plan = this.plans.get(query);
      if (!plan && this.generator.phase === 'ready') {
        plan = readPlan(
          await this.generator.expandDiscovery(
            instructions,
            query,
            schema,
            signal
          ),
          query
        );
        if (plan) this.plans.set(query, plan);
      }
      if (!plan || (!plan.phrases.length && !plan.titles.length)) return;
      const baseline = await original;
      signal.throwIfAborted();
      if (!baseline) return;
      const [resolved, expansions] = await Promise.all([
        Promise.all(
          plan.titles.map(({ title, year }) =>
            store.findExactTitle(
              title,
              {
                ...filters,
                yearFrom: Math.max(year, filters.yearFrom ?? year),
                yearTo: Math.min(year, filters.yearTo ?? year),
              },
              signal
            )
          )
        ),
        plan.phrases.length ? embed(plan.phrases, signal).catch(() => []) : [],
      ]);
      const seeds = resolved.flatMap((document) =>
        document ? [{ document, score: 0 }] : []
      );
      // Use indexed vectors for a pair of different seed synopses. Combine
      // them with phrase vectors in one pass over the existing index.
      const examples = await store.findSeeds(
        source,
        seeds.slice(0, 2).map(({ document }) => ({
          type: document.mediaType,
          id: document.sourceId,
        }))
      );
      const vectors = [
        ...expansions.map(quantize),
        ...examples.flatMap((entry) => (entry ? [entry.vector] : [])),
      ];
      const related = vectors.length
        ? await scan(vectors, signal).catch(() => [])
        : [];
      const candidates = discoveryShortlist(
        baseline,
        seeds,
        related.map((pool) =>
          pool.map((item) => ({ ...item, methods: ['semantic'] }))
        )
      );
      if (!candidates.length) return;
      const scores = await this.decision.scoreDiscovery(
        query,
        candidates.map(
          ({ document }) =>
            `Title: ${document.title}. ${document.mediaType === 'movie' ? 'Film' : 'TV series'}. ${documentText(document)}`
        ),
        signal
      );
      this.error = undefined;
      return candidates
        .map((item, index) => {
          const votes = Math.max(0, item.document.voteCount);
          const relevance = scores[index];
          const audience = Math.min(1, Math.log1p(votes) / Math.log(1001));
          return {
            ...item,
            score: relevance + 0.18 * audience * (relevance / 3),
            reranked: true,
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 30)
        .map((item, index) => ({ ...item, score: 1 / (10 + index) }));
    } catch (error) {
      if (!signal.aborted)
        this.error = error instanceof Error ? error.message : String(error);
      return undefined;
    } finally {
      clearTimeout(deadline);
      for (const parent of parents) parent.removeEventListener('abort', abort);
      this.busy = false;
      this.releaseWhenIdle(lifecycle);
    }
  }
}
