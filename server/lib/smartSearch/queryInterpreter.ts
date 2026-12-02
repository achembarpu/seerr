import { LRUCache } from 'lru-cache';
import { setTimeout as delay } from 'node:timers/promises';
import { QueryEngine } from './engine';
import { catalogTagKey } from './store';

export type QueryFormat = 'any' | 'movie' | 'tv' | 'short';

const catalogGenres = {
  action: 28,
  adventure: 12,
  animation: 16,
  comedy: 35,
  crime: 80,
  documentary: 99,
  drama: 18,
  family: 10751,
  fantasy: 14,
  history: 36,
  horror: 27,
  music: 10402,
  mystery: 9648,
  romance: 10749,
  'science fiction': 878,
  thriller: 53,
  war: 10752,
  western: 37,
} as const;
const genreNames = Object.keys(catalogGenres);
const formats = ['any', 'movie', 'tv', 'short'] as const;

export interface CatalogQueryPlan {
  format: QueryFormat;
  genreIds: number[];
  tags: string[];
}

const keywords = {
  type: 'array',
  items: { type: 'string', minLength: 2, maxLength: 30 },
  maxItems: 4,
};
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['format', 'evidence', 'genres', 'plot', 'mood'],
  properties: {
    format: { enum: formats },
    evidence: { type: 'string', maxLength: 36 },
    genres: { type: 'array', items: { enum: genreNames }, maxItems: 2 },
    plot: keywords,
    mood: { ...keywords, maxItems: 6 },
  },
};

const prompt = [
  'Interpret a search in a film and TV catalog. The fields are format, evidence, genres, plot, mood.',
  'Format: any by default. Choose movie for a requested film, tv for a requested show or series, short for a requested short film. Multiple acceptable formats means any. A subject mentioned inside a story does not set the format.',
  'Evidence: quote only the exact word or shortest phrase from the query that expresses the requested format. Do not copy surrounding adjectives or the subject. For any return an empty string.',
  'Genres: use only explicitly requested genres from the allowed catalog list. Include both genres in a combined genre request. A plot, subject or mood does not imply a genre. The list is ' +
    genreNames.join(', ') +
    '.',
  'Plot: 0–4 specific English catalog keywords for the requested subject. Translate into English. Name the familiar trope if one is described. Omit broad format terms and unsupported details.',
  'Mood: if a vibe is requested, list 4–6 distinct natural English mood tags. Think of emotional tone, pace, and atmosphere. Use standalone adjectives or short noun phrases; skip generic words and synonyms that differ only by inflection. Keep the same feeling. Otherwise return an empty list.',
  'Examples:',
  'película sobre robar cuadros → {"format":"movie","evidence":"película","genres":[],"plot":["art theft","heist"],"mood":[]}',
  'a film or miniseries about actors competing for one role → {"format":"any","evidence":"","genres":[],"plot":["audition","acting","rivalry"],"mood":[]}',
  'an unnerving show → {"format":"tv","evidence":"show","genres":[],"plot":[],"mood":["unsettling","disturbing","ominous","eerie"]}',
].join(' ');

const isFormat = (value: unknown): value is QueryFormat =>
  formats.some((format) => format === value);

const quoteKey = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

export function decodeQueryPlan(
  query: string,
  content: string
): CatalogQueryPlan | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== 'object') return undefined;
  const { format, evidence, genres, plot, mood } = payload as Record<
    string,
    unknown
  >;
  if (
    !isFormat(format) ||
    !Array.isArray(genres) ||
    !Array.isArray(plot) ||
    !Array.isArray(mood)
  )
    return undefined;
  const quote = typeof evidence === 'string' ? quoteKey(evidence) : '';
  const tags = new Map<string, string>();
  for (const tag of [...plot.slice(0, 4), ...mood.slice(0, 6)]) {
    if (typeof tag !== 'string' || tag.length > 30) continue;
    const key = catalogTagKey(tag);
    if (key.length >= 2 && !tags.has(key)) tags.set(key, tag.trim());
  }
  // A span the model also labelled as a subject or mood cannot prove a
  // requested format. Keep the tags, and search across formats in that case.
  const quotedFormat =
    quote.length >= 2 &&
    quote.length <= 36 &&
    quoteKey(query).includes(quote) &&
    !tags.has(catalogTagKey(quote));
  return {
    format: quotedFormat ? format : 'any',
    genreIds: [
      ...new Set(
        genres
          .slice(0, 2)
          .flatMap((genre) =>
            typeof genre === 'string' && Object.hasOwn(catalogGenres, genre)
              ? [catalogGenres[genre as keyof typeof catalogGenres]]
              : []
          )
      ),
    ],
    tags: [...tags.values()],
  };
}

export class QueryInterpreter {
  private readonly cache = new LRUCache<string, CatalogQueryPlan>({
    max: 256,
    ttl: 30 * 60 * 1000,
  });
  private busy = false;
  private retryAfter = 0;
  private runtime = new AbortController();
  private idleTimer?: NodeJS.Timeout;

  constructor(
    private readonly engine: Pick<
      QueryEngine,
      'start' | 'stop' | 'complete'
    > = new QueryEngine(() => 'auto')
  ) {}

  async interpret(
    query: string,
    signal?: AbortSignal
  ): Promise<CatalogQueryPlan | undefined> {
    const key = query.replace(/\s+/gu, ' ').trim();
    const cached = this.cache.get(key);
    if (cached) return cached;
    if (signal?.aborted || this.busy || performance.now() < this.retryAfter)
      return undefined;
    this.busy = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const runtime = this.runtime.signal;
    const request = new AbortController();
    const abort = () => request.abort();
    signal?.addEventListener('abort', abort, { once: true });
    runtime.addEventListener('abort', abort, { once: true });
    const wait = request.signal;
    try {
      // A first-use download can finish in the background. Give a resident
      // process time to start without stalling the first results indefinitely.
      const starting = this.engine.start(runtime).catch((error) => {
        if (!runtime.aborted) this.retryAfter = performance.now() + 30_000;
        throw error;
      });
      const ready = await Promise.race([
        starting.then(() => true),
        delay(2200, false, { signal: wait, ref: false }),
      ]);
      if (!ready) return undefined;
      wait.throwIfAborted();
      const output = await this.engine.complete(
        {
          messages: [
            { role: 'system', content: prompt },
            { role: 'user', content: key },
          ],
          response_format: { type: 'json_schema', json_schema: { schema } },
          max_tokens: 132,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
        },
        wait
      );
      if (!output) return undefined;
      const plan = decodeQueryPlan(key, output);
      if (plan && !wait.aborted) this.cache.set(key, plan);
      return plan;
    } catch {
      return undefined;
    } finally {
      signal?.removeEventListener('abort', abort);
      runtime.removeEventListener('abort', abort);
      request.abort();
      this.busy = false;
      if (!runtime.aborted) {
        this.idleTimer = setTimeout(() => this.engine.stop(), 5 * 60 * 1000);
        this.idleTimer.unref();
      }
    }
  }

  stop(): void {
    this.runtime.abort();
    this.runtime = new AbortController();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.cache.clear();
    this.retryAfter = 0;
    this.engine.stop();
  }
}
