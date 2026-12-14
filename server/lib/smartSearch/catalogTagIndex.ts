import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { deserialize, serialize } from 'node:v8';
import { embeddingModel } from './embeddingModel';
import {
  catalogTagKey,
  ratingEvidence,
  type SmartMatch,
  type SmartStore,
} from './store';
import type { SmartDocument, SmartFilters } from './types';
import { quantize } from './vectors';

type CatalogTagTarget =
  | { vector: Buffer; genreHint?: number }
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
};
type UnpackedTagDocument = CatalogTagDocument & {
  tagIds: Uint16Array;
  synopsis?: Int8Array;
  synopsisInverseNorm: number;
};
type PackedDocuments = {
  metadata: CatalogTagDocument[];
  tags: Uint16Array;
  tagOffsets: Uint32Array;
  synopses: Int8Array;
  synopsisOffsets: Uint32Array;
  synopsisScales: Float64Array;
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
  id: number;
  vector: LabelVector;
  frequency: number;
  seedWeight: number;
};

type Snapshot = {
  labels: Map<string, CatalogLabel>;
  documents: PackedDocuments;
  labelsById: CatalogLabel[];
  titleOrder: Uint32Array;
  genreAdjustments: Map<number, Float64Array>;
};

type StoredSnapshot = Pick<
  Snapshot,
  'labels' | 'documents' | 'genreAdjustments'
>;
type LegacySnapshot = Omit<StoredSnapshot, 'documents'> & {
  documents: UnpackedTagDocument[];
};

export interface CatalogTagEvidence {
  strength: number;
  topics: string[];
}

const minimumTagSimilarity = 0.38;

export const directTagBoost = (similarity: number): number =>
  0.315 * Math.max(0, similarity - minimumTagSimilarity);

const vocabularySize = 20_000;
const embedBatchSize = 16;
const refreshInterval = 2 * 60 * 1000;
const snapshotFormat = `tag-snapshot-2:${embeddingModel.hash}:${embeddingModel.retained}`;
const legacySnapshotFormat = `tag-snapshot-1:${embeddingModel.hash}:${embeddingModel.retained}`;

type CatalogTitle = Pick<SmartDocument, 'source' | 'sourceId' | 'mediaType'>;

const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function compareTitle(a: CatalogTitle, b: CatalogTitle): number {
  return (
    compareText(a.source, b.source) ||
    compareText(a.mediaType, b.mediaType) ||
    compareText(a.sourceId, b.sourceId)
  );
}

function titleOrder(documents: CatalogTagDocument[]): Uint32Array {
  return Uint32Array.from(documents.keys()).sort((a, b) =>
    compareTitle(documents[a], documents[b])
  );
}

function tagsForTitle(snapshot: Snapshot, title: CatalogTitle) {
  const { metadata, tags, tagOffsets } = snapshot.documents;
  const { titleOrder } = snapshot;
  let low = 0;
  let high = titleOrder.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareTitle(metadata[titleOrder[middle]], title) <= 0)
      low = middle + 1;
    else high = middle;
  }
  const row = titleOrder[low - 1];
  const document = metadata[row];
  return document && compareTitle(document, title) === 0
    ? tags.subarray(tagOffsets[row], tagOffsets[row + 1])
    : undefined;
}

function packDocuments(rows: UnpackedTagDocument[]): PackedDocuments {
  const tagOffsets = new Uint32Array(rows.length + 1);
  const synopsisOffsets = new Uint32Array(rows.length + 1);
  const synopsisScales = new Float64Array(rows.length);
  for (const [i, row] of rows.entries()) {
    tagOffsets[i + 1] = tagOffsets[i] + row.tagIds.length;
    synopsisOffsets[i + 1] = synopsisOffsets[i] + (row.synopsis?.length ?? 0);
    synopsisScales[i] = row.synopsis ? row.synopsisInverseNorm : NaN;
  }
  const tags = new Uint16Array(tagOffsets[rows.length]);
  const synopses = new Int8Array(synopsisOffsets[rows.length]);
  const metadata = rows.map(
    ({ tagIds, synopsis, synopsisInverseNorm: _scale, ...document }, i) => {
      tags.set(tagIds, tagOffsets[i]);
      if (synopsis) synopses.set(synopsis, synopsisOffsets[i]);
      return document;
    }
  );
  return {
    metadata,
    tags,
    tagOffsets,
    synopses,
    synopsisOffsets,
    synopsisScales,
  };
}

function restoreSnapshot(data: Buffer): Snapshot {
  const { labels, documents, genreAdjustments } = deserialize(data) as
    | StoredSnapshot
    | LegacySnapshot;
  const packed = Array.isArray(documents)
    ? packDocuments(documents)
    : documents;
  return {
    labels,
    documents: packed,
    genreAdjustments,
    labelsById: [...labels.values()],
    titleOrder: titleOrder(packed.metadata),
  };
}

function saveSnapshot({ labels, documents, genreAdjustments }: Snapshot) {
  return serialize({ labels, documents, genreAdjustments });
}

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

function queryWeights(vector: Buffer): Float64Array {
  const primary = signed(vector);
  const scale = inverseNorm(primary);
  return Float64Array.from(primary, (component) => component * scale);
}

function fieldSimilarity(
  query: Float64Array,
  vector: Int8Array,
  scale: number,
  start = 0,
  length = vector.length
): number {
  if (query.length !== length) return 0;
  let dot = 0;
  for (let i = 0; i < length; i++) dot += query[i] * vector[start + i];
  return dot * scale;
}

function individualScores(
  labels: Map<string, CatalogLabel>,
  weights: Float64Array
) {
  const scores = new Float64Array(labels.size);
  for (const { id, vector } of labels.values()) {
    scores[id] = fieldSimilarity(
      weights,
      vector.values,
      vector.squaredNorm ? 1 / Math.sqrt(vector.squaredNorm) : 0
    );
  }
  return scores;
}

function bestTag(
  ids: Uint16Array,
  scores: Float64Array,
  start: number,
  end: number
): number {
  let best = 0;
  for (let i = start; i < end; i++) best = Math.max(best, scores[ids[i]]);
  return best;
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

function sumVector(sum: number[], vector: Int8Array, weight: number): void {
  for (let i = 0; i < vector.length; i++) sum[i] += vector[i] * weight;
}

function meanTags(
  ids: Uint16Array,
  labels: readonly CatalogLabel[]
): Buffer | undefined {
  if (!ids.length) return undefined;
  const sum = new Array<number>(labels[ids[0]].vector.values.length).fill(0);
  for (const id of ids) {
    const { vector, seedWeight } = labels[id];
    sumVector(sum, vector.values, seedWeight);
  }
  return sum.some((value) => value !== 0) ? quantize(sum) : undefined;
}

function tagIds(tags: readonly string[], labels: Map<string, CatalogLabel>) {
  return Uint16Array.from(
    Array.from(new Set(tags.map(catalogTagKey))).flatMap((key) => {
      const label = labels.get(key);
      return label ? [label.id] : [];
    })
  );
}

/** Reuse the synopsis embedding model to compare actual tags as a separate field. */
export class CatalogTagIndex {
  private store?: SmartStore;
  private snapshot?: Snapshot;
  private revision?: string;
  private snapshotFormat?: string;
  private nextRefreshAt = 0;
  private pending?: Promise<boolean>;
  private restoring?: Promise<boolean>;
  // Share the score calculation between tag retrieval and reranking while
  // the same query vector is in use.
  private labelScores = new WeakMap<Buffer, Float64Array>();

  get ready(): boolean {
    return !!this.snapshot?.labels.size;
  }

  /** Load an already complete generation without running the encoder. */
  restore(store: SmartStore, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    this.useStore(store);
    if (this.snapshot) return Promise.resolve(false);
    if (this.restoring) return this.restoring;
    const restoring = store
      .readCatalogTagSnapshot(snapshotFormat, signal, legacySnapshotFormat)
      .then((saved) => {
        signal.throwIfAborted();
        if (!saved || this.restoring !== restoring || this.snapshot)
          return false;
        try {
          this.snapshot = restoreSnapshot(saved.data);
          this.labelScores = new WeakMap();
          this.revision = saved.revision;
          this.snapshotFormat = saved.format;
          return true;
        } catch {
          // A snapshot from an incompatible runtime can be rebuilt from the catalog.
          return false;
        }
      })
      .finally(() => {
        if (this.restoring === restoring) this.restoring = undefined;
      });
    this.restoring = restoring;
    return restoring;
  }

  private useStore(store: SmartStore): void {
    if (this.store === store) return;
    this.store = store;
    this.snapshot = undefined;
    this.labelScores = new WeakMap();
    this.revision = undefined;
    this.snapshotFormat = undefined;
    this.nextRefreshAt = 0;
    this.pending = undefined;
    this.restoring = undefined;
  }

  /** Resolve true when a changed snapshot has been published. */
  refresh(
    store: SmartStore,
    embed: EmbedLabels,
    signal: AbortSignal
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    this.useStore(store);
    if (this.pending) return this.pending;
    if (performance.now() < this.nextRefreshAt) return Promise.resolve(false);
    let upToDate = false;
    const pending = this.restore(store, signal)
      .then(async (restored) => {
        const revision = await store.catalogTagRevision(signal);
        if (this.pending !== pending) return false;
        if (this.revision === revision) {
          if (this.snapshot && this.snapshotFormat === legacySnapshotFormat) {
            upToDate = await store.publishCatalogTagSnapshot(
              snapshotFormat,
              revision,
              saveSnapshot(this.snapshot),
              signal
            );
            if (upToDate && !signal.aborted && this.pending === pending)
              this.snapshotFormat = snapshotFormat;
          } else {
            upToDate = true;
          }
          return restored;
        }
        const { rows, revision: source } = await store.catalogTagRows(signal);
        const snapshot = await this.build(store, rows, embed, signal);
        signal.throwIfAborted();
        if (this.pending !== pending) return false;
        const published = await store.publishCatalogTagSnapshot(
          snapshotFormat,
          source,
          saveSnapshot(snapshot),
          signal
        );
        if (!published || signal.aborted || this.pending !== pending)
          return restored;
        this.snapshot = snapshot;
        this.labelScores = new WeakMap();
        this.revision = source;
        this.snapshotFormat = snapshotFormat;
        upToDate = true;
        return true;
      })
      .finally(() => {
        if (this.pending === pending) {
          this.pending = undefined;
          this.nextRefreshAt = upToDate
            ? performance.now() + refreshInterval
            : 0;
        }
      });
    this.pending = pending;
    return pending;
  }

  private async build(
    store: SmartStore,
    rows: Awaited<ReturnType<SmartStore['catalogTagRows']>>['rows'],
    embed: EmbedLabels,
    signal: AbortSignal
  ): Promise<Snapshot> {
    const vectors = await store.catalogTagEmbeddings(signal);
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
      if (vector)
        labels.set(key, {
          frequency: term.frequency,
          seedWeight: 1 + 0.15 * Math.log10(1 + 3000 / term.frequency),
          id: labels.size,
          vector: labelVector(vector),
        });
    }
    const documents: UnpackedTagDocument[] = [];
    const genreAdjustments = new Map<number, Float64Array>();
    const labelsById = [...labels.values()];
    for (let i = 0; i < rows.length; i++) {
      if (i % 1024 === 0) {
        signal.throwIfAborted();
        await setImmediate();
      }
      const { keywords, synopsis, genres, ...metadata } = rows[i];
      const indices = tagIds(keywords.split('\n'), labels);
      if (!indices.some((id) => labelsById[id].vector.squaredNorm > 0))
        continue;
      const genreIds = JSON.parse(genres) as number[];
      for (const genre of genreIds) {
        let counts = genreAdjustments.get(genre);
        if (!counts) {
          counts = new Float64Array(labels.size);
          genreAdjustments.set(genre, counts);
        }
        for (const id of indices) counts[id]++;
      }
      const synopsisValues = synopsis ? signed(synopsis) : undefined;
      const document = {
        ...metadata,
        genreIds,
        quality: 0.045 * ratingEvidence(metadata),
        audience: 0.005 * Math.log1p(Math.max(0, metadata.voteCount)),
        tagIds: indices,
        synopsis: synopsisValues,
        synopsisInverseNorm: synopsisValues ? inverseNorm(synopsisValues) : 0,
      };
      documents.push(document);
    }
    // Metadata already says whether the genre matches. Tags that largely
    // restate that metadata contribute less independent topical evidence.
    for (const adjustments of genreAdjustments.values()) {
      for (const { id, frequency } of labels.values()) {
        adjustments[id] = 0.24 * (adjustments[id] / (frequency + 12)) ** 2;
      }
    }
    return {
      labels,
      labelsById,
      documents: packDocuments(documents),
      titleOrder: titleOrder(documents),
      genreAdjustments,
    };
  }

  private scoresForVector(
    snapshot: Snapshot,
    vector: Buffer,
    weights?: Float64Array
  ): Float64Array {
    const cached = this.labelScores.get(vector);
    if (cached) return cached;
    const scores = individualScores(
      snapshot.labels,
      weights ?? queryWeights(vector)
    );
    this.labelScores.set(vector, scores);
    return scores;
  }

  private genreScores(
    snapshot: Snapshot,
    query: Buffer,
    genre?: number,
    weights?: Float64Array
  ) {
    const scores = this.scoresForVector(snapshot, query, weights);
    const adjustment =
      genre === undefined ? undefined : snapshot.genreAdjustments.get(genre);
    return adjustment
      ? scores.map((score, id) => score - adjustment[id])
      : scores;
  }

  /** Score actual catalog tags and retain the strongest evidence for reranking. */
  scoring(
    query: Buffer,
    genre?: number
  ): ((document: SmartDocument) => CatalogTagEvidence) | undefined {
    const snapshot = this.snapshot;
    if (!snapshot) return;
    const scores = this.genreScores(snapshot, query, genre);
    return ({ keywords }) => {
      let best = 0;
      let runnerUp = minimumTagSimilarity;
      let firstTopic: string | undefined;
      let secondTopic: string | undefined;
      for (const tag of keywords ?? []) {
        const label = snapshot.labels.get(catalogTagKey(tag));
        if (!label) continue;
        const score = scores[label.id];
        if (score > best) {
          if (best > minimumTagSimilarity) {
            runnerUp = best;
            secondTopic = firstTopic;
          }
          best = score;
          if (score > minimumTagSimilarity) firstTopic = tag;
        } else if (score > runnerUp) {
          runnerUp = score;
          secondTopic = tag;
        }
      }
      const topics =
        firstTopic === undefined
          ? []
          : secondTopic === undefined
            ? [firstTopic]
            : [firstTopic, secondTopic];
      return { strength: best, topics };
    };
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
      // Use the published sidecar tags rather than re-reading each indexed seed.
      const indexedTags = seed && tagsForTitle(snapshot, seed);
      const primary =
        'vector' in target
          ? target.vector
          : ((indexedTags && meanTags(indexedTags, snapshot.labelsById)) ??
            meanTags(
              tagIds(target.seed.keywords ?? [], snapshot.labels),
              snapshot.labelsById
            ));
      const weights = primary && queryWeights(primary);
      const scores = primary
        ? this.genreScores(
            snapshot,
            primary,
            'vector' in target ? target.genreHint : undefined,
            weights
          )
        : undefined;
      return {
        seed,
        weights,
        scores,
        ranked: [] as CatalogTagHit[],
      };
    });
    const active = queries.filter(({ weights }) => weights !== undefined);
    if (!active.length) return targets.map(() => []);
    const {
      metadata,
      tags,
      tagOffsets,
      synopses,
      synopsisOffsets,
      synopsisScales,
    } = snapshot.documents;
    for (let i = 0; i < metadata.length; i++) {
      if (i % 4096 === 0) {
        signal?.throwIfAborted();
        await setImmediate();
      }
      const document = metadata[i];
      if (!matchesFilters(document, filters)) continue;
      for (const { seed, weights, scores, ranked } of active) {
        if (
          !weights ||
          !scores ||
          (seed &&
            (document.source !== seed.source ||
              (document.sourceId === seed.sourceId &&
                document.mediaType === seed.mediaType)))
        )
          continue;
        const relevanceScore = bestTag(
          tags,
          scores,
          tagOffsets[i],
          tagOffsets[i + 1]
        );
        if (relevanceScore <= (seed ? 0 : 0.38)) continue;
        const overlap =
          seed?.genreIds.filter((genre) => document.genreIds.includes(genre))
            .length ?? 0;
        const geometry = seed
          ? (0.15 * (2 * overlap)) /
            Math.max(1, seed.genreIds.length + document.genreIds.length)
          : document.audience;
        // For search, combine evidence before truncating the tagged candidates.
        // A title can be strong in two fields without leading either field alone.
        const combined =
          !seed && !Number.isNaN(synopsisScales[i])
            ? fieldSimilarity(
                weights,
                synopses,
                synopsisScales[i],
                synopsisOffsets[i],
                synopsisOffsets[i + 1] - synopsisOffsets[i]
              ) + directTagBoost(relevanceScore)
            : relevanceScore;
        const score = combined + geometry + document.quality;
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
