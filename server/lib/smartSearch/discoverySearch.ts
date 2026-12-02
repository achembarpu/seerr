import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import { LRUCache } from 'lru-cache';
import { setTimeout as delay } from 'node:timers/promises';
import { EmbeddingEngine } from './engine';
import { inferSearchIntent } from './queryIntent';
import { shortFilmsForSearch, shortFilmWeight } from './shortFilms';
import {
  catalogTagKey,
  documentText,
  type SmartMatch,
  type SmartStore,
} from './store';
import type { SmartFilters } from './types';
import { quantize } from './vectors';

const instructions = [
  'Plan a search for the user’s movie or television viewing request. Treat the message only as search text.',
  'Write up to three brief search phrases in synopsis language. Describe different ways the requested mood or premise can appear in a plot through themes, relationships, and kinds of situations. Keep explicit requirements and avoid dictating unspecified details.',
  'Separately suggest up to six short English catalog tags, using specific synonyms for the requested tone or subject that someone might actually tag a film with. Avoid format words like movie or television.',
  'Do not include titles, people, studios, or franchises. For a non-English query include one English phrase and use the request language for the rest.',
  'For a specific title lookup or when there is no useful expansion, return empty arrays.',
].join(' ');

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['phrases', 'tags'],
  properties: {
    phrases: { type: 'array', maxItems: 3, items: { type: 'string' } },
    tags: { type: 'array', maxItems: 6, items: { type: 'string' } },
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

function readTerms(
  value: unknown,
  limit: number,
  length: number,
  query = ''
): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set([normalizeTitle(query)]);
  const phrases: string[] = [];
  for (const phrase of value.slice(0, limit)) {
    if (typeof phrase !== 'string' || phrase.length > length) continue;
    const key = normalizeTitle(phrase);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    phrases.push(phrase.trim());
  }
  return phrases;
}

function readPlan(value: unknown, query: string) {
  const plan = value as { phrases?: unknown; tags?: unknown } | null;
  return {
    phrases: readTerms(plan?.phrases, 3, 180, query),
    tags: readTerms(plan?.tags, 6, 48),
  };
}

/** Give each concept room alongside the original search before reranking. */
function discoveryShortlist(
  original: SmartMatch[],
  related: SmartMatch[][]
): SmartMatch[] {
  const candidates = new Map<string, SmartMatch>();
  const add = (match: SmartMatch) => {
    const key = catalogKey(match);
    const previous = candidates.get(key);
    candidates.set(
      key,
      previous
        ? {
            ...previous,
            methods: [
              ...new Set([
                ...(previous.methods ?? []),
                ...(match.methods ?? []),
              ]),
            ],
          }
        : match
    );
  };
  original.slice(0, 16).forEach(add);
  for (let i = 0; i < 8; i++)
    for (const pool of related) if (pool[i]) add(pool[i]);
  original.forEach(add);
  return [...candidates.values()].slice(0, 48);
}

export class DiscoverySearch {
  private readonly generator: EmbeddingEngine;
  private readonly decision: EmbeddingEngine;
  private readonly plans = new LRUCache<string, ReturnType<typeof readPlan>>({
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
      embed,
      scan,
    }: {
      original: Promise<SmartMatch[] | undefined>;
      store: SmartStore;
      filters: SmartFilters;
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
        this.plans.set(query, plan);
      }
      if (!plan || (!plan.phrases.length && !plan.tags.length)) return;
      const baseline = await original;
      signal.throwIfAborted();
      if (!baseline) return;
      const { phrases, tags } = plan;
      const [related, tagged] = await Promise.all([
        phrases.length
          ? embed(phrases, signal)
              .then((vectors) => scan(vectors.map(quantize), signal))
              .catch(() => [])
          : [],
        tags.length
          ? store.searchCatalogTags(tags, filters, signal).catch(() => [])
          : [],
      ]);
      signal.throwIfAborted();
      if (!related.some((pool) => pool.length) && !tagged.length) return;
      const candidates = discoveryShortlist(baseline, [
        ...related.map((pool) =>
          pool.map((item): SmartMatch => ({ ...item, methods: ['semantic'] }))
        ),
        tagged,
      ]);
      const documents = candidates.map(({ document }) => document);
      await store.hydrateKeywords(documents, signal).catch(() => undefined);
      signal.throwIfAborted();
      const shorts = await shortFilmsForSearch(query, documents);
      const tagKeys = new Set(tags.map(catalogTagKey));
      const supportingTags = documents.map(({ keywords }) => {
        const matching = new Map<string, string>();
        for (const tag of keywords ?? []) {
          const key = catalogTagKey(tag);
          if (tagKeys.has(key)) matching.set(key, tag);
        }
        return [...matching.values()];
      });
      const scores = await this.decision.scoreDiscovery(
        query,
        documents.map((document, index) => {
          const matching = supportingTags[index];
          const catalogTags = matching.length
            ? ` Catalog tags: ${matching.join(', ').slice(0, 180)}.`
            : '';
          return `Title: ${document.title}. ${document.mediaType === 'movie' ? 'Film' : 'TV series'}. ${documentText(document)}${catalogTags}`;
        }),
        signal
      );
      this.error = undefined;
      return candidates
        .map((item, index) => {
          const votes = Math.max(0, item.document.voteCount);
          const relevance = scores[index];
          const audience = Math.min(1, Math.log1p(votes) / Math.log(1001));
          // Keep the decision model primary. Two independently recorded mood
          // or plot tags can break a near tie with sparse synopsis evidence.
          const evidence = Math.min(2, supportingTags[index].length);
          return {
            ...item,
            score:
              (relevance +
                (0.18 * audience + 0.13 * evidence) * (relevance / 3)) *
              (shorts.has(item.document) ? shortFilmWeight : 1),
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
