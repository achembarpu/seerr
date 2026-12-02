import { LRUCache } from 'lru-cache';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import {
  catalogTagKey,
  ratingEvidence,
  type SmartMatch,
  type SmartStore,
} from './store';
import type { SmartDocument, SmartFilters } from './types';
import { quantize } from './vectors';

type CatalogTagTarget =
  | { vector: Buffer; labels?: readonly string[] }
  | { seed: SmartDocument };

type EmbedLabels = (
  labels: string[],
  signal: AbortSignal
) => Promise<number[][]>;

type CatalogTagDocument = Pick<
  SmartDocument,
  | 'source'
  | 'sourceId'
  | 'mediaType'
  | 'originalLanguage'
  | 'year'
  | 'voteCount'
  | 'voteAverage'
  | 'genreIds'
> & {
  id: number;
  audience: number;
  quality: number;
  vector: Int8Array;
  inverseNorm: number;
};

type CatalogTagHit = Pick<
  CatalogTagDocument,
  'id' | 'source' | 'sourceId' | 'mediaType'
> & { score: number; relevanceScore: number };

type LabelVector = {
  values: Int8Array;
  squaredNorm: number;
};

type CatalogLabel = {
  name: string;
  vector: LabelVector;
  context?: LabelVector;
  frequency: number;
};

type Snapshot = {
  labels: Map<string, CatalogLabel>;
  documents: CatalogTagDocument[];
  vectorsByTitle: Map<string, Buffer>;
};

const vocabularySize = 20_000;
const contextSampleSize = 12;
const embedBatchSize = 16;
const refreshInterval = 2 * 60 * 1000;

const titleKey = (
  document: Pick<SmartDocument, 'source' | 'sourceId' | 'mediaType'>
) => JSON.stringify([document.source, document.mediaType, document.sourceId]);

const signed = (vector: Buffer) =>
  new Int8Array(vector.buffer, vector.byteOffset, vector.byteLength);

function squaredNorm(vector: Int8Array): number {
  let norm = 0;
  for (const component of vector) norm += component * component;
  return norm;
}

function inverseNorm(vector: Int8Array): number {
  const norm = squaredNorm(vector);
  return norm ? 1 / Math.sqrt(norm) : 0;
}

function labelVector(vector: Buffer): LabelVector {
  const values = signed(vector);
  return { values, squaredNorm: squaredNorm(values) };
}

function queryWeights(vector: Buffer, selected?: Buffer): Float64Array {
  const primary = signed(vector);
  if (selected?.length !== primary.length) {
    const scale = inverseNorm(primary);
    return Float64Array.from(primary, (component) => component * scale);
  }
  const guidance = signed(selected);
  const scale = 0.65 * inverseNorm(primary);
  const guidanceScale = 0.35 * inverseNorm(guidance);
  return Float64Array.from(
    primary,
    (component, index) => component * scale + guidance[index] * guidanceScale
  );
}

function fieldSimilarity(
  query: Float64Array,
  document: CatalogTagDocument
): number {
  const { vector } = document;
  if (query.length !== vector.length) return 0;
  let dot = 0;
  for (let i = 0; i < vector.length; i++) dot += query[i] * vector[i];
  return dot * document.inverseNorm;
}

const matchesFilters = (document: CatalogTagDocument, filters: SmartFilters) =>
  (!filters.mediaType || filters.mediaType === document.mediaType) &&
  (!filters.language || filters.language === document.originalLanguage) &&
  (filters.yearFrom === undefined ||
    (document.year !== null && document.year >= filters.yearFrom)) &&
  (filters.yearTo === undefined ||
    (document.year !== null && document.year <= filters.yearTo)) &&
  (filters.minRating === undefined ||
    document.voteAverage >= filters.minRating) &&
  (filters.minVotes === undefined || document.voteCount >= filters.minVotes) &&
  (filters.genre === undefined || document.genreIds.includes(filters.genre));

function sumVector(sum: number[], vector: Int8Array, weight = 1): void {
  for (let i = 0; i < vector.length; i++) sum[i] += vector[i] * weight;
}

function meanTags(
  tags: readonly string[],
  labels: Map<string, CatalogLabel>
): Buffer | undefined {
  const keys = new Set(tags.map(catalogTagKey));
  let sum: number[] | undefined;
  for (const key of keys) {
    const label = labels.get(key);
    if (!label) continue;
    sum ??= new Array<number>(label.vector.values.length).fill(0);
    const weight = 1 + 0.15 * Math.log10(1 + 3000 / label.frequency);
    sumVector(sum, label.vector.values, weight);
  }
  return sum?.some((value) => value !== 0) ? quantize(sum) : undefined;
}

function bestLabels(
  labels: Iterable<CatalogLabel>,
  vector: Buffer,
  limit: number,
  field: 'vector' | 'context'
): string[] {
  const query = labelVector(vector);
  const ranked: { name: string; score: number }[] = [];
  for (const label of labels) {
    const candidate = label[field];
    if (!candidate) continue;
    const values = candidate.values;
    let dot = 0;
    const scale = query.squaredNorm * candidate.squaredNorm;
    if (scale && query.values.length === values.length) {
      for (let i = 0; i < values.length; i++)
        dot += query.values[i] * values[i];
    }
    ranked.push({
      name: label.name,
      score: scale ? dot / Math.sqrt(scale) : 0,
    });
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ name }) => name);
}

/** Reuse the synopsis embedding model to compare actual tags as a separate field. */
export class CatalogTagIndex {
  private store?: SmartStore;
  private snapshot?: Snapshot;
  private revision?: string;
  private nextRefreshAt = 0;
  private pending?: Promise<boolean>;
  private readonly labelSearches = new LRUCache<string, string[]>({ max: 64 });

  get ready(): boolean {
    return !!this.snapshot?.labels.size;
  }

  /** Resolve true when a changed snapshot has been published. */
  refresh(
    store: SmartStore,
    embed: EmbedLabels,
    signal: AbortSignal
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.store !== store) {
      this.store = store;
      this.snapshot = undefined;
      this.labelSearches.clear();
      this.revision = undefined;
      this.nextRefreshAt = 0;
      this.pending = undefined;
    }
    if (this.pending) return this.pending;
    const revision = store.catalogTagRevision;
    if (this.revision === revision || performance.now() < this.nextRefreshAt)
      return Promise.resolve(false);
    const pending = this.build(store, embed, signal)
      .then((snapshot) => {
        signal.throwIfAborted();
        if (this.pending !== pending) return false;
        this.snapshot = snapshot;
        this.labelSearches.clear();
        this.revision = revision;
        return true;
      })
      .finally(() => {
        if (this.pending === pending) {
          this.pending = undefined;
          this.nextRefreshAt = signal.aborted
            ? 0
            : performance.now() + refreshInterval;
        }
      });
    this.pending = pending;
    return pending;
  }

  private async build(
    store: SmartStore,
    embed: EmbedLabels,
    signal: AbortSignal
  ): Promise<Snapshot> {
    const [rows, vectors] = await Promise.all([
      store.catalogTagRows(signal),
      store.catalogTagEmbeddings(signal),
    ]);
    const terms = new Map<string, { name: string; frequency: number }>();
    for (const { keywords } of rows) {
      const actual = new Map(
        keywords.split('\n').map((tag) => [catalogTagKey(tag), tag])
      );
      actual.delete('');
      for (const [key, name] of actual) {
        const existing = terms.get(key);
        if (existing) existing.frequency++;
        else terms.set(key, { name, frequency: 1 });
      }
    }
    const vocabulary = [...terms]
      .sort(
        ([aKey, a], [bKey, b]) =>
          b.frequency - a.frequency || aKey.localeCompare(bKey)
      )
      .slice(0, vocabularySize);
    const missing = vocabulary.filter(([key]) => !vectors.has(key));
    for (let offset = 0; offset < missing.length; offset += embedBatchSize) {
      signal.throwIfAborted();
      const batch = missing.slice(offset, offset + embedBatchSize);
      const embeddings = await embed(
        batch.map(([, term]) => term.name),
        signal
      );
      if (embeddings.length !== batch.length)
        throw new Error(
          'Tag embedding response did not match the requested labels'
        );
      const saved = batch.map(
        ([key], i) => [key, quantize(embeddings[i])] as const
      );
      signal.throwIfAborted();
      await store.saveCatalogTagEmbeddings(saved, signal);
      for (const [key, vector] of saved) vectors.set(key, vector);
      await setImmediate();
    }
    if (vectors.size > vocabularySize + 1_000)
      await store.pruneCatalogTagEmbeddings(
        vocabulary.map(([key]) => key),
        signal
      );
    const labels = new Map<string, CatalogLabel>();
    for (const [key, term] of vocabulary) {
      const vector = vectors.get(key);
      if (vector) labels.set(key, { ...term, vector: labelVector(vector) });
    }
    const documents: CatalogTagDocument[] = [];
    const vectorsByTitle = new Map<string, Buffer>();
    const contexts = new Map<string, { vector: number[]; count: number }>();
    for (let i = 0; i < rows.length; i++) {
      if (i % 1024 === 0) {
        signal.throwIfAborted();
        await setImmediate();
      }
      const { keywords, synopsis, genres, ...metadata } = rows[i];
      const tags = keywords.split('\n');
      const vector = meanTags(tags, labels);
      if (!vector) continue;
      const signedVector = signed(vector);
      const document = {
        ...metadata,
        genreIds: JSON.parse(genres) as number[],
        vector: signedVector,
        inverseNorm: inverseNorm(signedVector),
        quality: 0.045 * ratingEvidence(metadata),
        audience: 0.005 * Math.log1p(Math.max(0, metadata.voteCount)),
      };
      documents.push(document);
      vectorsByTitle.set(titleKey(document), vector);
      if (!synopsis) continue;
      const synopsisValues = signed(synopsis);
      for (const key of new Set(tags.map(catalogTagKey))) {
        const label = labels.get(key);
        if (
          !label ||
          label.frequency < 2 ||
          label.vector.values.length !== synopsis.length
        )
          continue;
        const context = contexts.get(key) ?? {
          vector: new Array<number>(synopsis.length).fill(0),
          count: 0,
        };
        if (context.count >= contextSampleSize) continue;
        sumVector(context.vector, synopsisValues);
        context.count++;
        contexts.set(key, context);
      }
    }
    for (const [key, context] of contexts) {
      const label = labels.get(key);
      if (label && context.vector.some((component) => component !== 0))
        label.context = labelVector(quantize(context.vector));
    }
    return { labels, documents, vectorsByTitle };
  }

  labels(
    query: Buffer,
    fragments: readonly Buffer[] = [],
    limit = 160
  ): string[] {
    if (!this.snapshot) return [];
    const { labels } = this.snapshot;
    const parts = fragments.slice(0, 4);
    const key = JSON.stringify([
      limit,
      query.toString('base64'),
      ...parts.map((part) => part.toString('base64')),
    ]);
    const cached = this.labelSearches.get(key);
    if (cached) return [...cached];
    const nearest = bestLabels(
      labels.values(),
      query,
      Math.max(24, limit),
      'vector'
    );
    const result = [
      ...new Set([
        ...nearest.slice(0, 24),
        ...bestLabels(labels.values(), query, 48, 'context'),
        ...parts.flatMap((fragment, index) =>
          bestLabels(
            labels.values(),
            fragment,
            index === 0 ? 144 : 24,
            'vector'
          )
        ),
        ...nearest,
      ]),
    ].slice(0, limit);
    this.labelSearches.set(key, result);
    return [...result];
  }

  async search(
    store: SmartStore,
    target: CatalogTagTarget,
    filters: SmartFilters,
    limit = 64,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    return (await this.searchMany(store, [target], filters, limit, signal))[0];
  }

  async searchMany(
    store: SmartStore,
    targets: readonly CatalogTagTarget[],
    filters: SmartFilters,
    limit = 64,
    signal?: AbortSignal
  ): Promise<SmartMatch[][]> {
    signal?.throwIfAborted();
    const snapshot = this.store === store ? this.snapshot : undefined;
    const count = Math.min(120, Math.floor(limit));
    if (!snapshot || count <= 0) return targets.map(() => []);
    const queries = targets.map((target) => {
      const seed = 'seed' in target ? target.seed : undefined;
      const primary =
        'vector' in target
          ? target.vector
          : (snapshot.vectorsByTitle.get(titleKey(target.seed)) ??
            meanTags(target.seed.keywords ?? [], snapshot.labels));
      const selected =
        'vector' in target && target.labels
          ? meanTags(target.labels.slice(0, 5), snapshot.labels)
          : undefined;
      return {
        seed,
        weights: primary && queryWeights(primary, selected),
        ranked: [] as CatalogTagHit[],
      };
    });
    const active = queries.filter(({ weights }) => weights !== undefined);
    if (!active.length) return targets.map(() => []);
    for (let i = 0; i < snapshot.documents.length; i++) {
      if (i % 4096 === 0) {
        signal?.throwIfAborted();
        await setImmediate();
      }
      const document = snapshot.documents[i];
      if (!matchesFilters(document, filters)) continue;
      for (const { seed, weights, ranked } of active) {
        if (
          !weights ||
          (seed &&
            (document.source !== seed.source ||
              (document.sourceId === seed.sourceId &&
                document.mediaType === seed.mediaType)))
        )
          continue;
        const relevanceScore = fieldSimilarity(weights, document);
        if (relevanceScore <= 0) continue;
        const overlap =
          seed?.genreIds.filter((genre) => document.genreIds.includes(genre))
            .length ?? 0;
        const geometry = seed
          ? (0.15 * (2 * overlap)) /
            Math.max(1, seed.genreIds.length + document.genreIds.length)
          : document.audience;
        const score = relevanceScore + geometry + document.quality;
        const worst = ranked.at(-1);
        if (
          ranked.length === count &&
          worst &&
          (worst.score > score ||
            (worst.score === score && worst.id < document.id))
        )
          continue;
        ranked.push({
          id: document.id,
          source: document.source,
          sourceId: document.sourceId,
          mediaType: document.mediaType,
          score,
          relevanceScore,
        });
        ranked.sort((a, b) => b.score - a.score || a.id - b.id);
        if (ranked.length > count) ranked.pop();
      }
    }
    return Promise.all(
      queries.map(({ ranked }) =>
        store.loadCatalogTagMatches(ranked, filters, signal)
      )
    );
  }
}
