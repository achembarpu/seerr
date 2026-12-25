import type { MatchExplanation } from '@server/models/Search';
import { createHash } from 'crypto';
import { LRUCache } from 'lru-cache';
import { endianness } from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { documentEmbeddingText } from './embeddingModel';
import {
  installPackedVectors,
  packedVectorDimensions,
  packedVectorFilters,
} from './packedVectors';
import {
  hydrateCatalogRatings,
  ratingSnapshotName,
  ratingSnapshotVersion,
} from './ratingSnapshot';
import {
  type SmartDocument,
  type SmartFilters,
  type SmartMediaType,
} from './types';
import { prepareCosine } from './vectors';

export interface SmartMatch {
  document: SmartDocument;
  score: number;
  relevanceScore?: number;
  seedTitle?: string;
  seedBasis?: MatchExplanation['basis'];
  sharedGenreIds?: number[];
  sharedThemeCount?: number;
  topics?: string[];
  methods?: (
    | 'semantic'
    | 'lexical'
    | 'tmdb-keyword'
    | 'tmdb-similar'
    | 'tmdb-recommendation'
  )[];
}
export const documentText = (document: SmartDocument): string => {
  const genres: Record<number, string> = {
    28: 'action',
    12: 'adventure',
    16: 'animation',
    35: 'comedy',
    80: 'crime',
    99: 'documentary',
    18: 'drama',
    10751: 'family',
    14: 'fantasy',
    36: 'history',
    27: 'horror',
    10402: 'music',
    9648: 'mystery',
    10749: 'romance',
    878: 'science fiction',
    10770: 'television movie',
    53: 'thriller',
    10752: 'war',
    37: 'western',
    10759: 'action adventure',
    10762: 'children',
    10763: 'news',
    10764: 'reality',
    10765: 'science fiction fantasy',
    10766: 'soap opera',
    10767: 'talk show',
    10768: 'war politics',
  };
  const labels = document.genreIds
    .map((id) => genres[id])
    .filter(Boolean)
    .join(', ');
  return Array.from(
    `${labels ? `Genres: ${labels}. ` : ''}${document.overview}`
      .replace(/\s+/gu, ' ')
      .trim()
  )
    .slice(0, 450)
    .join('');
};
export const embeddingTextHash = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
export const documentHash = (document: SmartDocument): string =>
  embeddingTextHash(documentEmbeddingText(document));

type Row = {
  id: number;
  vector: Buffer;
  document: string;
  hash: string;
  voteCount: number;
};
const neighborAudience = {
  rankCap: 0.04,
  buckets: 1000,
  votePrior: 80,
  ratingFloor: 6,
  ratingRange: 2.4,
};
// Add a bounded audience prior to the single neighbor heap. The cosine stored
// with each hit stays comparable with candidates from other retrieval paths.
const neighborAudienceColumn = `CAST(${neighborAudience.buckets}.0
  * (voteCount / (voteCount + ${neighborAudience.votePrior}.0))
  * max(0.0, min(1.0, (voteAverage - ${neighborAudience.ratingFloor}.0) / ${neighborAudience.ratingRange})) AS INTEGER)`;
const titleAudienceBonuses = Array.from(
  { length: neighborAudience.buckets + 1 },
  (_, bucket) => neighborAudience.rankCap * (bucket / neighborAudience.buckets)
);
const nativeTitleAudienceBonuses = Buffer.from(
  Float64Array.from(titleAudienceBonuses).buffer
);
const neighborAudienceBonus = (votes: number, average: number) => {
  const rating = Math.max(
    0,
    Math.min(
      1,
      (average - neighborAudience.ratingFloor) / neighborAudience.ratingRange
    )
  );
  const bucket = Math.floor(
    neighborAudience.buckets *
      (votes / (votes + neighborAudience.votePrior)) *
      rating
  );
  return titleAudienceBonuses[bucket] ?? 0;
};
// Search uses audience evidence during candidate selection as well as ranking.
export const searchAudienceBonus = (votes: number) =>
  0.18 * Math.min(1, Math.log1p(Math.max(0, votes)) / Math.log1p(1000));
/** Shrink noisy ratings toward the catalog average. */
export function ratingEvidence(
  doc: Pick<SmartDocument, 'voteAverage' | 'voteCount'>
): number {
  const { voteAverage, voteCount } = doc;
  if (
    !Number.isFinite(voteAverage) ||
    !Number.isFinite(voteCount) ||
    voteAverage <= 0 ||
    voteCount <= 0
  )
    return 0;
  const confidence = voteCount / (voteCount + 250);
  return Math.max(-1, Math.min(1, (voteAverage - 6.7) / 3.3)) * confidence;
}

const searchVoteBonuses = Buffer.from(
  Float64Array.from({ length: 1001 }, (_, votes) => searchAudienceBonus(votes))
    .buffer
);
const neighborVoteBonus = (votes: number) =>
  0.015 * Math.min(1, Math.log1p(votes) / Math.log1p(1000));
const neighborVoteBonuses = Array.from(
  { length: 1001 },
  (_, votes) => 0.015 * (Math.log1p(votes) / Math.log(1001))
);
const nativeNeighborVoteBonuses = Buffer.from(
  Float64Array.from(neighborVoteBonuses).buffer
);
const vectorRankings = {
  catalog: {
    voteColumn: 'min(voteCount, 1000)',
    voteTable: searchVoteBonuses,
    bonus: searchAudienceBonus,
  },
  neighbors: {
    voteColumn: 'voteCount',
    voteTable: nativeNeighborVoteBonuses,
    bonus: (votes: number) =>
      neighborVoteBonuses[votes] ?? neighborVoteBonus(votes),
  },
  titleNeighbors: {
    voteColumn: neighborAudienceColumn,
    voteTable: nativeTitleAudienceBonuses,
    bonus: neighborAudienceBonus,
  },
};
type VectorRanking = keyof typeof vectorRankings;
const littleEndian = endianness() === 'LE';

type NeighborOptions = {
  retain?: number;
  preferAudience?: boolean;
  fullScan?: (scan: () => Promise<DenseHit[][]>) => Promise<DenseHit[][]>;
};
type DenseHit = { id: number; score: number; document?: string };
type NeighborPool = {
  revision: number;
  hits: DenseHit[];
  epoch: string;
  token: string;
  exhaustive: boolean;
};
const neighborReserve = 24;
const parallelSearchMinDocuments = 100_000;
const vectorPartitions = 6;
const languageIndexMaxCandidates = 50_000;
const diskNeighborhoods = 128;
const diskNeighborKey = (key: string) =>
  createHash('sha256').update('neighbors-v1:').update(key).digest('hex');
const neighborChangeRetention = 8192;
const maxNeighborDelta = 4096;
const minKeywordEnrichmentVotes = 100;
const minRelatedKeywordVotes = 5;
const minRelatedPlotVotes = 10;
const maxCatalogTagDocuments = 120_000;
const maxKeywords = 64;
const maxKeywordLength = 120;
const readMmapBytes = 0x7fff0000;
const maxDenseReadAheadBytes = 2 * 1024 ** 3;
const plotStopwords = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'about',
  'this',
  'that',
  'their',
  'have',
  'who',
  'are',
  'was',
  'were',
  'where',
  'when',
  'what',
  'film',
  'movie',
  'movies',
  'show',
  'shows',
  'series',
]);
const wordsIn = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function relatedPlotTerms(doc: SmartDocument): string[] {
  const title = new Set(wordsIn(foldText(doc.title)));
  // Keep long story terms and skip names echoed from the title. Capitalized
  // words elsewhere get a chance when a synopsis has too few lowercase terms.
  const overview = doc.overview.slice(0, 1000).match(/[\p{L}\p{M}]+/gu) ?? [];
  const terms = overview.filter(
    (word) => word === word.toLowerCase() || !/^[A-Z][a-z]+$/u.test(word)
  );
  return [
    ...new Set(
      (terms.length >= 6 ? terms : overview)
        .map(foldText)
        .filter(
          (word) =>
            word.length >= (/^[a-z]+$/u.test(word) ? 4 : 2) &&
            !plotStopwords.has(word) &&
            !title.has(word)
        )
    ),
  ].slice(0, 64);
}
export const plotSearchWords = (query: string): string[] =>
  [
    ...new Set(
      wordsIn(query).filter((word) =>
        /^[a-z0-9]+$/u.test(word)
          ? word.length >= 3 && !plotStopwords.has(word)
          : Array.from(word).length >= 2
      )
    ),
  ].slice(0, 8);
export const foldText = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC');
export const catalogTagKey = (value: string): string =>
  wordsIn(foldText(value)).join('');
const keywordPrefix = (word: string): boolean => /^[a-z]{5,}$/u.test(word);
const ftsTerms = (words: readonly string[], allowPrefixes = false): string =>
  words
    .map(
      (word) =>
        `"${word.replace(/"/g, '""')}"${allowPrefixes && keywordPrefix(word) ? '*' : ''}`
    )
    .join(' OR ');

export function shortFilmByRuntime(
  document: SmartDocument
): boolean | undefined {
  if (document.mediaType !== 'movie') return false;
  if (typeof document.runtime === 'number' && document.runtime > 0)
    return document.runtime <= 40;
}

export function isShortFilm(document: SmartDocument): boolean {
  const known = shortFilmByRuntime(document);
  if (known !== undefined) return known;
  const tags = new Set(document.keywords?.map(catalogTagKey));
  if (tags.has('shortcompilation')) return false;
  return (
    tags.has('shortfilm') ||
    tags.has('shortfilms') ||
    /^(?:in )?(?:(?:this is )?(?:a|an)|this|the) (?:award-winning |animated |stop[- ]motion |documentary )*short (?:film\b|documentary\b)|^(?:an?|this) (?:animated|stop[- ]motion) short\b/iu.test(
      document.overview.trim()
    )
  );
}

// Only explicit keyword arrays are published. An empty string is the
// coverage row for titles whose source returned no keywords.
const storedKeywords = (document: string): string =>
  `COALESCE((SELECT group_concat(substr(value, 1, ${maxKeywordLength}), char(10))
    FROM json_each(${document}, '$.keywords') WHERE type = 'text' AND key < ${maxKeywords}), '')`;

const plotTitle = (row = '') => `json_extract(${row}document, '$.title')`;
const plotOverview = (row = '') => `json_extract(${row}document, '$.overview')`;
const plotContent = "content='smart_plot_content'";
const insertPlot = `INSERT INTO smart_fts(rowid, title, overview)
  VALUES (new.id, ${plotTitle('new.')}, ${plotOverview('new.')});`;
const deletePlot = `INSERT INTO smart_fts(smart_fts, rowid, title, overview)
  VALUES ('delete', old.id, ${plotTitle('old.')}, ${plotOverview('old.')});`;
const plotTriggers = `
  CREATE TRIGGER smart_fts_insert AFTER INSERT ON smart_documents
    BEGIN ${insertPlot} END;
  CREATE TRIGGER smart_fts_delete AFTER DELETE ON smart_documents
    BEGIN ${deletePlot} END;
  CREATE TRIGGER smart_fts_update AFTER UPDATE OF id, document ON smart_documents
    WHEN old.id != new.id OR ${plotTitle('old.')} IS NOT ${plotTitle('new.')}
      OR ${plotOverview('old.')} IS NOT ${plotOverview('new.')}
    BEGIN ${deletePlot} ${insertPlot} END;
`;

const metadataConditions = (filters: SmartFilters) => {
  const clauses = [];
  const values: (string | number)[] = [];
  if (filters.mediaType) {
    clauses.push('d.mediaType = ?');
    values.push(filters.mediaType);
  }
  if (filters.language) {
    clauses.push('d.language = ?');
    values.push(filters.language);
  }
  if (filters.yearFrom !== undefined) {
    clauses.push('d.year >= ?');
    values.push(filters.yearFrom);
  }
  if (filters.yearTo !== undefined) {
    clauses.push('d.year <= ?');
    values.push(filters.yearTo);
  }
  if (filters.minRating !== undefined) {
    clauses.push('d.voteAverage >= ?');
    values.push(filters.minRating);
  }
  if (filters.minVotes !== undefined) {
    clauses.push('d.voteCount >= ?');
    values.push(filters.minVotes);
  }
  if (filters.genre !== undefined) {
    clauses.push('EXISTS (SELECT 1 FROM json_each(d.genres) WHERE value = ?)');
    values.push(filters.genre);
  }
  return { clauses, values };
};

const isTransientDatabase = (filename: string) =>
  filename === ':memory:' ||
  filename === '' ||
  filename.startsWith('file::memory:') ||
  /[?&]mode=memory(?:&|$)/u.test(filename);

export class SmartStore {
  private db: sqlite3.Database;
  private lexicalTask?: Promise<void>;
  private lexicalController?: AbortController;
  private lexicalPaused = false;
  private lexicalComplete = false;
  private closing = false;
  private lexicalCount = 0;
  private lexicalTotal = 0;
  private lexicalError?: string;
  private readonly activeSearches = new Set<Promise<void>>();
  private idleDenseReader?: sqlite3.Database;
  private readonly idleSearchReaders: sqlite3.Database[] = [];
  private readonly nativeReaders = new WeakSet<sqlite3.Database>();
  private readonly neighbors = new LRUCache<string, NeighborPool>({
    max: 48,
    maxSize: 4096,
    sizeCalculation: ({ hits }) => Math.max(1, hits.length),
  });
  private readonly neighborVectors = new WeakMap<SmartDocument, Buffer>();
  private neighborWrite: Promise<unknown> = Promise.resolve();
  private readonly neighborWork = new Map<
    string,
    { limit: number; promise: Promise<SmartMatch[][]> }
  >();
  private canLoadVectorExtension = true;
  private vectorExtensionLoaded = false;
  private nativeVoteRanking?: boolean;
  private nativeBatchRanking?: boolean;
  private nativeRankedBatch?: boolean;
  private packedVectors = false;
  private nativeGenreFilter?: boolean;
  private denseReadAhead?: Promise<void>;
  private relatedMetadataAvailable = false;
  private textMetadataAvailable = false;
  private metadataIndexTask?: Promise<void>;
  private keywordTokenization: Promise<void> = Promise.resolve();
  constructor(
    private readonly filename: string,
    private readonly vectorExtension = process.env.SEERR_VECTOR_EXTENSION
  ) {
    this.db = new sqlite3.Database(filename);
  }
  async ratingsVersion(): Promise<string | undefined> {
    if (isTransientDatabase(this.filename)) return undefined;
    return ratingSnapshotVersion(
      path.join(path.dirname(this.filename), ratingSnapshotName)
    ).catch(() => undefined);
  }

  async hydrateRatings(documents: SmartDocument[], signal?: AbortSignal) {
    if (isTransientDatabase(this.filename)) return;
    await hydrateCatalogRatings(
      path.join(path.dirname(this.filename), ratingSnapshotName),
      documents,
      signal
    ).catch(() => undefined);
  }

  get vectorBackend() {
    return this.vectorExtensionLoaded && this.canLoadVectorExtension
      ? 'sqlite'
      : 'javascript';
  }

  private run(
    sql: string,
    params: (string | number | Buffer | null)[] = [],
    db = this.db
  ): Promise<number> {
    return new Promise((resolve, reject) =>
      db.run(sql, params, function (error) {
        if (error) reject(error);
        else resolve(this.changes);
      })
    );
  }
  private all<T>(
    sql: string,
    params: (string | number | Buffer)[] = [],
    db = this.db
  ): Promise<T[]> {
    return new Promise((resolve, reject) =>
      db.all<T>(sql, params, (error, rows) =>
        error ? reject(error) : resolve(rows)
      )
    );
  }

  private async read<T>(
    query: (connection: sqlite3.Database, transient: boolean) => Promise<T>,
    dense = false,
    snapshot = dense,
    pooled = true
  ): Promise<T> {
    if (this.closing) throw new Error('Search index is closing');
    // In-memory and temporary databases cannot be reopened by filename.
    const transient = isTransientDatabase(this.filename);
    let finish: () => void = () => undefined;
    const active = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.activeSearches.add(active);
    let connection: sqlite3.Database | undefined;
    let began = false;
    let completed = false;
    try {
      if (transient) connection = this.db;
      else if (pooled && dense) {
        connection = this.idleDenseReader;
        this.idleDenseReader = undefined;
      } else if (pooled) {
        connection = this.idleSearchReaders.pop();
      }
      if (!connection) {
        connection = await new Promise<sqlite3.Database>((resolve, reject) => {
          const reader: sqlite3.Database = new sqlite3.Database(
            this.filename,
            sqlite3.OPEN_READONLY,
            (error) => (error ? reject(error) : resolve(reader))
          );
        });
        // Use SQLite's standard mmap ceiling for demand-paged reads of
        // shortlisted documents. Other VFSes can fall back to cached I/O.
        if (pooled)
          await this.run(
            `PRAGMA mmap_size=${readMmapBytes}`,
            [],
            connection
          ).catch(() => undefined);
      }
      if (snapshot && !transient) {
        await this.run('BEGIN', [], connection);
        began = true;
      }
      const result = await query(connection, transient);
      completed = true;
      return result;
    } finally {
      try {
        if (!transient && connection) {
          const reset =
            !began ||
            (await this.run('ROLLBACK', [], connection).then(
              () => true,
              () => false
            ));
          if (pooled && completed && reset && !this.closing) {
            if (dense && !this.idleDenseReader) {
              this.idleDenseReader = connection;
              connection = undefined;
            } else if (!dense && this.idleSearchReaders.length < 4) {
              this.idleSearchReaders.push(connection);
              connection = undefined;
            }
          }
          if (connection) await this.closeConnection(connection);
        }
      } finally {
        this.activeSearches.delete(active);
        finish();
      }
    }
  }

  private closeConnection(connection: sqlite3.Database): Promise<void> {
    return new Promise((resolve, reject) =>
      connection.close((error) => (error ? reject(error) : resolve()))
    );
  }

  private readSearch<T>(
    query: (connection: sqlite3.Database) => Promise<T>,
    signal?: AbortSignal,
    snapshot = false,
    pooled = true
  ): Promise<T> {
    return this.read(
      async (connection, transient) => {
        signal?.throwIfAborted();
        const interrupt = () => connection.interrupt();
        if (!transient)
          signal?.addEventListener('abort', interrupt, { once: true });
        try {
          const result = await query(connection);
          signal?.throwIfAborted();
          return result;
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        } finally {
          if (!transient) signal?.removeEventListener('abort', interrupt);
        }
      },
      false,
      snapshot,
      pooled
    );
  }

  private readSearchRows<T>(
    sql: string,
    params: (string | number)[],
    signal?: AbortSignal
  ): Promise<T[]> {
    return this.readSearch(
      (connection) => this.all<T>(sql, params, connection),
      signal
    );
  }

  async initialize(): Promise<number> {
    await this.run('PRAGMA journal_mode=WAL');
    await this.run(`CREATE TABLE IF NOT EXISTS smart_documents (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, sourceId TEXT NOT NULL, mediaType TEXT NOT NULL,
      language TEXT NOT NULL, year INTEGER, voteAverage REAL NOT NULL, voteCount INTEGER NOT NULL,
      genres TEXT NOT NULL, hash TEXT NOT NULL, document TEXT NOT NULL,
      UNIQUE(source, sourceId, mediaType))`);
    await this.run(
      'CREATE INDEX IF NOT EXISTS smart_filters ON smart_documents(mediaType, language, year)'
    );
    await this.run(
      'CREATE INDEX IF NOT EXISTS smart_original_language ON smart_documents(language)'
    );
    await this.installVectorTable();
    // Keep selective lookups on the row-oriented vector table indexed.
    await this.run(
      'CREATE INDEX IF NOT EXISTS smart_vector_language ON smart_vectors(language, id)'
    );
    await this.run(
      'CREATE INDEX IF NOT EXISTS smart_vector_language_votes ON smart_vectors(language, voteCount, id)'
    );
    await this.run(
      'CREATE INDEX IF NOT EXISTS smart_document_language ON smart_documents(language, id, voteCount)'
    );
    await this.run(
      'CREATE TABLE IF NOT EXISTS smart_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    );
    await this.installDocumentCount();
    await this.compactDatabase();
    await this.run(
      'CREATE TABLE IF NOT EXISTS smart_neighbor_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id INTEGER NOT NULL)'
    );
    await this.run(`CREATE TABLE IF NOT EXISTS smart_neighborhoods_v2 (
      key TEXT PRIMARY KEY, revision INTEGER NOT NULL, hits TEXT NOT NULL,
      exhaustive INTEGER NOT NULL, used INTEGER NOT NULL, epoch TEXT NOT NULL, token TEXT NOT NULL
    )`);
    for (const [action, row] of [
      ['INSERT', 'new'],
      ['DELETE', 'old'],
    ]) {
      // The log starts empty on an existing index. Each mutation publishes
      // with the actual document, including on another SQLite connection.
      await this
        .run(`CREATE TRIGGER IF NOT EXISTS smart_neighbors_${action.toLowerCase()}
        AFTER ${action} ON smart_documents BEGIN
        INSERT INTO smart_neighbor_changes(id) VALUES (${row}.id);
        DELETE FROM smart_neighbor_changes
        WHERE seq <= last_insert_rowid() - ${neighborChangeRetention}
        AND last_insert_rowid() % 256 = 0;
        END`);
    }
    await this.installNeighborUpdateTrigger();
    await this.installNeighborLineage();
    await this.installVectorIngest();
    if (
      littleEndian &&
      !isTransientDatabase(this.filename) &&
      (await this.loadNativeReader(this.db))
    ) {
      const [packed] = await this.all(
        "SELECT 1 FROM pragma_function_list WHERE name = 'seerr_top_blocks_v1'"
      );
      if (packed) {
        if ((await this.getState('packedVectorGeneration')) === undefined)
          await this.execTransaction(this.db, installPackedVectors);
        this.packedVectors = true;
      }
    }
    const plotIndex = await this.plotDefinition();
    if (!plotIndex) await this.installPlotIndex(this.db);
    this.lexicalComplete = !plotIndex || plotIndex.includes(plotContent);
    await this
      .run(`CREATE VIRTUAL TABLE IF NOT EXISTS smart_keywords USING fts5(
      keywords, detail=none, tokenize='porter unicode61 remove_diacritics 2'
    )`);
    await this.run(
      'CREATE VIRTUAL TABLE IF NOT EXISTS smart_keyword_terms USING fts5vocab(smart_keywords, row)'
    );
    // Reuse label embeddings across tag snapshots for this catalog model.
    await this.run(`CREATE TABLE IF NOT EXISTS smart_tag_embeddings_v1 (
      label TEXT PRIMARY KEY, vector BLOB NOT NULL
    )`);
    await this.run(`CREATE INDEX IF NOT EXISTS smart_keyword_enrichment
      ON smart_documents(source, voteCount DESC, id)
      WHERE voteCount >= ${minKeywordEnrichmentVotes}`);
    await this.run(`CREATE TRIGGER IF NOT EXISTS smart_keywords_insert
      AFTER INSERT ON smart_documents
      WHEN json_type(new.document, '$.keywords') = 'array' BEGIN
      INSERT INTO smart_keywords(rowid, keywords)
      VALUES (new.id, ${storedKeywords('new.document')});
    END`);
    await this.installKeywordUpdateTrigger();
    await this.run(`CREATE TRIGGER IF NOT EXISTS smart_keywords_delete
      AFTER DELETE ON smart_documents BEGIN
      DELETE FROM smart_keywords WHERE rowid = old.id;
    END`);
    await this.installCatalogTagSnapshot();
    // The rebuilt plot index and its write triggers commit together, so its
    // document count matches the catalog. Only a legacy index can be partial.
    const catalogCount = this.read((connection) => this.count(connection));
    [this.lexicalTotal, this.lexicalCount] = await Promise.all([
      catalogCount,
      this.lexicalComplete ? catalogCount : this.countLexical(),
    ]);
    const indexes = new Set(
      (
        await this.all<{ name: string }>(
          `SELECT name FROM sqlite_schema WHERE type = 'index'
           AND name IN ('smart_related_metadata', 'smart_text_metadata')`
        )
      ).map(({ name }) => name)
    );
    this.relatedMetadataAvailable = indexes.has('smart_related_metadata');
    this.textMetadataAvailable = indexes.has('smart_text_metadata');
    if (!this.relatedMetadataAvailable || !this.textMetadataAvailable) {
      this.metadataIndexTask = this.buildMetadataIndexes().catch(
        () => undefined
      );
      if (!this.lexicalTotal || isTransientDatabase(this.filename))
        await this.metadataIndexTask;
    }
    this.resumeLexical();
    return this.lexicalTotal;
  }

  /** Keep the exact catalog size in the same transaction as document writes. */
  private async installDocumentCount(): Promise<void> {
    const [existing] = await this.all(
      "SELECT 1 FROM smart_state WHERE key = 'catalogDocumentCount'"
    );
    if (existing) return;
    await this.execTransaction(
      this.db,
      `INSERT INTO smart_state(key, value)
      SELECT 'catalogDocumentCount', (SELECT count(*) FROM smart_documents)
      WHERE NOT EXISTS (SELECT 1 FROM smart_state WHERE key = 'catalogDocumentCount');
      CREATE TRIGGER IF NOT EXISTS smart_document_count_insert
      AFTER INSERT ON smart_documents BEGIN
        UPDATE smart_state SET value = value + 1 WHERE key = 'catalogDocumentCount';
      END;
      CREATE TRIGGER IF NOT EXISTS smart_document_count_delete
      AFTER DELETE ON smart_documents BEGIN
        UPDATE smart_state SET value = value - 1 WHERE key = 'catalogDocumentCount';
      END;`
    );
  }

  private async buildMetadataIndexes(): Promise<void> {
    // Separate readers can continue searching while SQLite builds the indexes.
    const separate = !isTransientDatabase(this.filename);
    const writer = separate
      ? await new Promise<sqlite3.Database>((resolve, reject) => {
          const connection: sqlite3.Database = new sqlite3.Database(
            this.filename,
            sqlite3.OPEN_READWRITE,
            (error) => (error ? reject(error) : resolve(connection))
          );
        })
      : this.db;
    try {
      await this.run(
        `CREATE INDEX IF NOT EXISTS smart_related_metadata
         ON smart_documents(id, source, mediaType, voteCount, language, year, voteAverage, genres)
         WHERE voteCount >= ${minRelatedKeywordVotes}`,
        [],
        writer
      );
      this.relatedMetadataAvailable = true;
      await this.run(
        `CREATE INDEX IF NOT EXISTS smart_text_metadata
         ON smart_documents(id, mediaType, language, year, voteCount, voteAverage, genres)`,
        [],
        writer
      );
      this.textMetadataAvailable = true;
    } finally {
      if (separate) await this.closeConnection(writer);
    }
  }

  /** Move existing embeddings once, without regenerating them. */
  private async installVectorTable(): Promise<void> {
    const columns = await this.all<{ name: string }>(
      'PRAGMA table_info(smart_documents)'
    );
    if (!columns.some(({ name }) => name === 'vector')) {
      const [{ exists }] = await this.all<{ exists: number }>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='smart_vectors') AS 'exists'"
      );
      if (exists) return;
      const [{ n }] = await this.all<{ n: number }>(
        'SELECT count(*) AS n FROM smart_documents'
      );
      if (n)
        throw new Error('Missing vector table in an existing search index');
      await this.run(`CREATE TABLE smart_vectors (
        id INTEGER PRIMARY KEY, vector BLOB NOT NULL, voteCount REAL NOT NULL,
        mediaType TEXT NOT NULL, language TEXT NOT NULL, year INTEGER,
        voteAverage REAL NOT NULL, genres TEXT NOT NULL
      )`);
      return;
    }
    try {
      await new Promise<void>((resolve, reject) =>
        this.db.exec(
          `BEGIN IMMEDIATE;
          DROP INDEX IF EXISTS smart_dense_cover;
          DROP TABLE IF EXISTS smart_neighborhoods;
          DROP TRIGGER IF EXISTS smart_neighbors_update;
          CREATE TABLE smart_vectors (
            id INTEGER PRIMARY KEY, vector BLOB NOT NULL, voteCount REAL NOT NULL,
            mediaType TEXT NOT NULL, language TEXT NOT NULL, year INTEGER,
            voteAverage REAL NOT NULL, genres TEXT NOT NULL
          );
          INSERT INTO smart_vectors(id, vector, voteCount, mediaType, language, year, voteAverage, genres)
            SELECT id, vector, voteCount, mediaType, language, year, voteAverage, genres FROM smart_documents ORDER BY id;
          ALTER TABLE smart_documents DROP COLUMN vector;
          COMMIT;`,
          (error) => (error ? reject(error) : resolve())
        )
      );
    } catch (error) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  /** Pack the one vector table once, including after an interrupted upgrade. */
  private async compactDatabase(): Promise<void> {
    if (isTransientDatabase(this.filename)) return;
    const [{ page_size }] = await this.all<{ page_size: number }>(
      'PRAGMA page_size'
    );
    // Legacy databases can have interleaved vector, document and FTS pages
    // even when their page size is already correct. Repack large native
    // catalogs once, after seeding the inexpensive catalog size.
    const packVectors =
      process.platform === 'darwin' &&
      !!this.vectorExtension &&
      (await this.count()) >= parallelSearchMinDocuments &&
      !(await this.getState('packedVectorLayout'));
    if (page_size === 32768 && !packVectors) return;
    const [{ journal_mode }] = await this.all<{ journal_mode: string }>(
      'PRAGMA journal_mode=DELETE'
    );
    if (journal_mode !== 'delete')
      throw new Error('Cannot compact a search database that is in use');
    try {
      await this.run('PRAGMA page_size=32768');
      await this.run('VACUUM');
      if (packVectors) await this.setState('packedVectorLayout', '1');
    } finally {
      await this.all('PRAGMA journal_mode=WAL');
    }
  }

  /** A single INSERT updates the document and its only vector atomically. */
  private async installVectorIngest(): Promise<void> {
    await this.run(`CREATE TABLE IF NOT EXISTS smart_vector_inputs (
      source TEXT NOT NULL, sourceId TEXT NOT NULL, mediaType TEXT NOT NULL,
      language TEXT NOT NULL, year INTEGER, voteAverage REAL NOT NULL, voteCount REAL NOT NULL,
      genres TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL, document TEXT NOT NULL
    )`);
    await this.run(`CREATE TRIGGER IF NOT EXISTS smart_vector_inputs_insert
      AFTER INSERT ON smart_vector_inputs BEGIN
        INSERT INTO smart_documents(source, sourceId, mediaType, language, year, voteAverage, voteCount, genres, hash, document)
          VALUES (new.source, new.sourceId, new.mediaType, new.language, new.year, new.voteAverage, new.voteCount, new.genres, new.hash, new.document)
          ON CONFLICT(source, sourceId, mediaType) DO NOTHING;
        INSERT INTO smart_vectors(id, vector, voteCount, mediaType, language, year, voteAverage, genres)
          SELECT d.id, new.vector, new.voteCount, new.mediaType, new.language, new.year, new.voteAverage, new.genres
          FROM smart_documents d WHERE d.source = new.source AND d.sourceId = new.sourceId AND d.mediaType = new.mediaType
          AND (NOT EXISTS (SELECT 1 FROM smart_vectors WHERE id = d.id)
            OR d.hash != new.hash OR d.document != new.document
            OR (json_type(new.document, '$.keywords') = 'array'
              AND (SELECT keywords FROM smart_keywords WHERE rowid = d.id) IS NOT ${storedKeywords('new.document')}))
          ON CONFLICT(id) DO UPDATE SET vector=excluded.vector, voteCount=excluded.voteCount,
            mediaType=excluded.mediaType, language=excluded.language, year=excluded.year,
            voteAverage=excluded.voteAverage, genres=excluded.genres
          WHERE smart_vectors.vector IS NOT excluded.vector OR smart_vectors.voteCount IS NOT excluded.voteCount
            OR smart_vectors.mediaType IS NOT excluded.mediaType OR smart_vectors.language IS NOT excluded.language
            OR smart_vectors.year IS NOT excluded.year OR smart_vectors.voteAverage IS NOT excluded.voteAverage
            OR smart_vectors.genres IS NOT excluded.genres;
        UPDATE smart_documents SET language=new.language, year=new.year, voteAverage=new.voteAverage,
          voteCount=new.voteCount, genres=new.genres, hash=new.hash, document=new.document
          WHERE source=new.source AND sourceId=new.sourceId AND mediaType=new.mediaType
          AND (hash != new.hash OR document != new.document
            OR (json_type(new.document, '$.keywords') = 'array'
              AND (SELECT keywords FROM smart_keywords WHERE rowid = smart_documents.id) IS NOT ${storedKeywords('new.document')}));
        DELETE FROM smart_vector_inputs WHERE rowid = new.rowid;
      END`);
    await this.run(`CREATE TRIGGER IF NOT EXISTS smart_vectors_delete
      AFTER DELETE ON smart_documents BEGIN
        DELETE FROM smart_vectors WHERE id = old.id;
      END`);
    await this.run(`CREATE TRIGGER IF NOT EXISTS smart_vectors_update
      AFTER UPDATE OF vector ON smart_vectors WHEN old.vector IS NOT new.vector BEGIN
        INSERT INTO smart_neighbor_changes(id) VALUES (new.id);
        DELETE FROM smart_neighbor_changes
        WHERE seq <= last_insert_rowid() - ${neighborChangeRetention}
        AND last_insert_rowid() % 256 = 0;
      END`);
  }

  private async installNeighborLineage(): Promise<void> {
    // A sequence number and file inode can both be reused after an in-place
    // restore. A random token on every change distinguishes those histories.
    try {
      await new Promise<void>((resolve, reject) => {
        this.db.exec(
          `BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS smart_neighbor_lineage (
            seq INTEGER PRIMARY KEY, token TEXT NOT NULL
          );
          CREATE TRIGGER IF NOT EXISTS smart_neighbor_lineage_insert
          AFTER INSERT ON smart_neighbor_changes BEGIN
            INSERT INTO smart_neighbor_lineage(seq, token)
              VALUES (new.seq, lower(hex(randomblob(16))));
          END;
          CREATE TRIGGER IF NOT EXISTS smart_neighbor_lineage_delete
          AFTER DELETE ON smart_neighbor_changes BEGIN
            DELETE FROM smart_neighbor_lineage WHERE seq = old.seq;
          END;
          INSERT OR IGNORE INTO smart_state(key, value)
            VALUES ('compactEpoch', lower(hex(randomblob(16))));
          INSERT OR IGNORE INTO smart_neighbor_lineage(seq, token)
            SELECT MAX(seq), lower(hex(randomblob(16))) FROM smart_neighbor_changes
            HAVING MAX(seq) IS NOT NULL;
          COMMIT;`,
          (error) => (error ? reject(error) : resolve())
        );
      });
    } catch (error) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  private async installNeighborUpdateTrigger(): Promise<void> {
    // A description or keyword update can change the returned document, but
    // it cannot change the vector shortlist. Record only changes that affect
    // the scan's score or filters; cached hits are hydrated on every read.
    const sql = `CREATE TRIGGER smart_neighbors_update AFTER UPDATE ON smart_documents
      WHEN old.id IS NOT new.id OR old.source IS NOT new.source
        OR old.sourceId IS NOT new.sourceId OR old.mediaType IS NOT new.mediaType
        OR old.language IS NOT new.language OR old.year IS NOT new.year
        OR old.voteAverage IS NOT new.voteAverage OR old.voteCount IS NOT new.voteCount
        OR old.genres IS NOT new.genres
      BEGIN
        INSERT INTO smart_neighbor_changes(id) SELECT old.id WHERE old.id != new.id;
        INSERT INTO smart_neighbor_changes(id) VALUES (new.id);
        DELETE FROM smart_neighbor_changes
        WHERE seq <= last_insert_rowid() - ${neighborChangeRetention}
        AND last_insert_rowid() % 256 = 0;
      END`;
    const [existing] = await this.all<{ sql: string }>(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'smart_neighbors_update'"
    );
    if (existing?.sql === sql) return;
    try {
      await new Promise<void>((resolve, reject) => {
        this.db.exec(
          `BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS smart_neighbors_update; ${sql}; COMMIT;`,
          (error) => (error ? reject(error) : resolve())
        );
      });
    } catch (error) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  private async installKeywordUpdateTrigger(): Promise<void> {
    const sql = `CREATE TRIGGER smart_keywords_update AFTER UPDATE OF id, document ON smart_documents
        WHEN old.id != new.id OR (json_type(new.document, '$.keywords') = 'array'
          AND (SELECT keywords FROM smart_keywords WHERE rowid = new.id)
            IS NOT ${storedKeywords('new.document')})
        BEGIN
          DELETE FROM smart_keywords WHERE rowid = new.id;
          INSERT INTO smart_keywords(rowid, keywords)
          SELECT new.id, ${storedKeywords('new.document')}
          WHERE json_type(new.document, '$.keywords') = 'array'
          UNION ALL
          SELECT new.id, keywords FROM smart_keywords
          WHERE rowid = old.id AND json_type(new.document, '$.keywords') IS NOT 'array';
          DELETE FROM smart_keywords WHERE rowid = old.id AND old.id != new.id;
        END`;
    const [existing] = await this.all<{ sql: string }>(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'smart_keywords_update'"
    );
    if (existing?.sql === sql) return;
    await this.execTransaction(
      this.db,
      `DROP TRIGGER IF EXISTS smart_keywords_update;
      ${sql};`
    );
  }

  private async execTransaction(
    writer: sqlite3.Database,
    sql: string
  ): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        writer.exec(`BEGIN IMMEDIATE; ${sql} COMMIT;`, (error) =>
          error ? reject(error) : resolve()
        );
      });
    } catch (error) {
      await this.run('ROLLBACK', [], writer).catch(() => undefined);
      throw error;
    }
  }

  private async plotDefinition(writer = this.db): Promise<string | undefined> {
    const [table] = await this.all<{ sql: string }>(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'smart_fts'",
      [],
      writer
    );
    return table?.sql;
  }

  private async installPlotIndex(
    writer: sqlite3.Database,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    await this.run('BEGIN IMMEDIATE', [], writer);
    try {
      const current = await this.plotDefinition(writer);
      signal?.throwIfAborted();
      if (!current?.includes(plotContent)) {
        // Readers see the full old index until the new postings, content view
        // and write triggers commit together on this separate WAL connection.
        await new Promise<void>((resolve, reject) => {
          writer.exec(
            `DROP TRIGGER IF EXISTS smart_fts_insert;
             DROP TRIGGER IF EXISTS smart_fts_update;
             DROP TRIGGER IF EXISTS smart_fts_delete;
             DROP TABLE IF EXISTS smart_plot_terms;
             DROP TABLE IF EXISTS smart_fts;
             CREATE VIEW smart_plot_content AS SELECT id,
               ${plotTitle()} AS title, ${plotOverview()} AS overview FROM smart_documents;
             CREATE VIRTUAL TABLE smart_fts USING fts5(title, overview, ${plotContent},
               content_rowid='id', columnsize=1, tokenize='unicode61 remove_diacritics 2');
             CREATE VIRTUAL TABLE smart_plot_terms USING fts5vocab(smart_fts, col);
             ${plotTriggers}`,
            (error) => (error ? reject(error) : resolve())
          );
        });
        signal?.throwIfAborted();
        await this.run(
          "INSERT INTO smart_fts(smart_fts) VALUES ('rebuild')",
          [],
          writer
        );
        signal?.throwIfAborted();
        await this.run(
          "DELETE FROM smart_state WHERE key = 'lexicalCursor'",
          [],
          writer
        );
      }
      signal?.throwIfAborted();
      await this.run('COMMIT', [], writer);
    } catch (error) {
      await this.run('ROLLBACK', [], writer).catch(() => undefined);
      throw error;
    }
  }

  pauseLexical(): void {
    this.lexicalPaused = true;
    this.lexicalController?.abort();
  }

  resumeLexical(): void {
    this.lexicalPaused = false;
    if (this.closing || this.lexicalTask || this.lexicalComplete) return;
    this.lexicalError = undefined;
    const controller = new AbortController();
    this.lexicalController = controller;
    this.lexicalTask = this.upgradePlotIndex(controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted)
          this.lexicalError =
            error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.lexicalController = undefined;
        this.lexicalTask = undefined;
        if (controller.signal.aborted && !this.lexicalPaused)
          this.resumeLexical();
      });
  }

  private async upgradePlotIndex(signal: AbortSignal): Promise<void> {
    const separate = !isTransientDatabase(this.filename);
    const writer = separate
      ? await new Promise<sqlite3.Database>((resolve, reject) => {
          const connection: sqlite3.Database = new sqlite3.Database(
            this.filename,
            sqlite3.OPEN_READWRITE,
            (error) => (error ? reject(error) : resolve(connection))
          );
        })
      : this.db;
    const interrupt = () => writer.interrupt();
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      await this.installPlotIndex(writer, signal);
      this.lexicalComplete = true;
      this.lexicalTotal = await this.count();
      this.lexicalCount = this.lexicalTotal;
    } finally {
      signal.removeEventListener('abort', interrupt);
      if (separate) await this.closeConnection(writer);
    }
  }

  lexicalStatus() {
    return {
      indexed: this.lexicalCount,
      total: Math.max(this.lexicalCount, this.lexicalTotal),
      indexing: !!this.lexicalTask && !this.lexicalPaused,
      complete: this.lexicalComplete,
      error: this.lexicalError,
    };
  }

  async searchLexical(
    query: string,
    filters: SmartFilters = {},
    limit = 60,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    signal?.throwIfAborted();
    const words = plotSearchWords(query);
    if (!words.length) return [];
    // Plot search uses whole terms; title typo/substring matching has its own
    // index. Prefix expansion of common words can stall SQLite for minutes.
    const { clauses, values } = metadataConditions(filters);
    const match = "smart_fts MATCH ? AND smart_fts.rank MATCH 'bm25()'";
    const shortReleaseRange =
      !!filters.language &&
      filters.yearFrom !== undefined &&
      filters.yearTo !== undefined &&
      filters.yearTo - filters.yearFrom < 10;
    // Preselect a small eligible set through a metadata index. With a short
    // release range, score only the eligible FTS matches instead of asking
    // FTS5 to sort every posting before it applies the date filter.
    const eligibleIndex = shortReleaseRange
      ? 'smart_filters'
      : !filters.language &&
          this.relatedMetadataAvailable &&
          (filters.minVotes ?? 0) >= 100
        ? 'smart_related_metadata'
        : undefined;
    const eligibility = [
      ...(shortReleaseRange && !filters.mediaType
        ? [
            // Constrain the first column of smart_filters so SQLite can seek
            // to the requested language and years for each catalog format.
            'd.mediaType IN (SELECT DISTINCT mediaType FROM smart_documents INDEXED BY smart_filters)',
          ]
        : []),
      ...(eligibleIndex === 'smart_related_metadata'
        ? [`d.voteCount >= ${minRelatedKeywordVotes}`]
        : []),
      ...clauses,
    ];
    // Test language and vote eligibility using a small covering index before
    // reading document bodies. Unlike the vector table, this also includes
    // titles whose embeddings have not been generated yet.
    // CROSS JOIN fixes the order across SQLite versions: test the covering
    // metadata index before seeking into the large document table.
    const languageJoin = filters.language
      ? `CROSS JOIN smart_documents eligible INDEXED BY smart_document_language
          ON eligible.language = ? AND eligible.id = smart_fts.rowid${
            filters.minVotes !== undefined ? ' AND eligible.voteCount >= ?' : ''
          }`
      : '';
    const languageValues = languageJoin
      ? [
          filters.language!,
          ...(filters.minVotes !== undefined ? [filters.minVotes] : []),
        ]
      : [];
    const expression = `overview : (${ftsTerms(words)})`;
    // FTS ranking can be expensive for broad terms. Isolate it so it cannot
    // delay indexing or other search reads.
    const rows = await this.readSearchRows<{ document: string; rank: number }>(
      eligibleIndex
        ? `WITH allowed AS MATERIALIZED (
            SELECT d.id FROM smart_documents d INDEXED BY ${eligibleIndex}
            WHERE ${eligibility.join(' AND ')}
          ), ranked AS MATERIALIZED (
            SELECT smart_fts.rowid AS id,
              ${shortReleaseRange ? 'bm25(smart_fts)' : 'smart_fts.rank'} AS rank
            FROM smart_fts CROSS JOIN allowed a ON a.id = smart_fts.rowid
            WHERE ${shortReleaseRange ? 'smart_fts MATCH ?' : match}
            ORDER BY ${shortReleaseRange ? 'rank, smart_fts.rowid' : 'smart_fts.rank'} LIMIT ?
          )
          SELECT d.document, r.rank FROM ranked r
          CROSS JOIN smart_documents d ON d.id = r.id
          ORDER BY r.rank, r.id`
        : clauses.length
          ? `WITH ranked AS MATERIALIZED (
              SELECT smart_fts.rowid AS id, smart_fts.rank AS rank
              FROM smart_fts ${languageJoin} CROSS JOIN smart_documents d ${this.textMetadataIndex}
                ON d.id = smart_fts.rowid
              WHERE ${[match, ...clauses].join(' AND ')} ORDER BY smart_fts.rank LIMIT ?
            )
            SELECT d.document, r.rank FROM ranked r
            CROSS JOIN smart_documents d ON d.id = r.id
            ORDER BY r.rank`
          : `WITH ranked AS MATERIALIZED (
              SELECT rowid AS id, bm25(smart_fts) AS score
              FROM smart_fts WHERE smart_fts MATCH ?
              ORDER BY score, rowid LIMIT ?
            )
            SELECT d.document, r.score AS rank FROM ranked r
            CROSS JOIN smart_documents d ON d.id = r.id
            ORDER BY r.score, r.id`,
      eligibleIndex
        ? [...values, expression, limit]
        : [...languageValues, expression, ...values, limit],
      signal
    );
    signal?.throwIfAborted();
    const terms = words.map(foldText);
    const minimum = words.length >= 4 ? Math.ceil(words.length / 3) : 1;
    return rows
      .map((row) => ({
        document: JSON.parse(row.document) as SmartDocument,
        score: -row.rank,
        methods: ['lexical'] as SmartMatch['methods'],
      }))
      .filter(({ document }) => {
        const text = foldText(document.overview);
        return terms.filter((word) => text.includes(word)).length >= minimum;
      });
  }

  /** Complement dense neighbors with locally indexed, specific plot terms. */
  async searchRelatedPlots(
    seed: SmartDocument,
    filters: SmartFilters,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    const words = relatedPlotTerms(seed);
    if (words.length < 2) return [];
    const seedWords = new Set(words);
    const concept = (word: string) => {
      const singular = word.slice(0, -1);
      return /^[a-z]{4,}s$/u.test(word) &&
        !singular.endsWith('s') &&
        seedWords.has(singular)
        ? singular
        : word;
    };
    const metadataIndex = this.relatedMetadataIndex;
    return this.readSearch(
      async (connection) => {
        const minimum = Math.min(
          12,
          Math.max(2, Math.floor(this.lexicalCount / 20000))
        );
        const maximum = Math.max(100, Math.floor(this.lexicalCount * 0.035));
        let candidates: string[];
        let tokens:
          | Map<string, { stems: string[]; queryTerms: string[] }>
          | undefined;
        if (words.some((word) => /[^\p{ASCII}]/u.test(word))) {
          // unicode61 may split a single written word into multiple tokens.
          // Use the index tokenizer for frequency lookup, but keep the whole
          // original word for the phrase query and verification below.
          const tokenized = await this.tokenizeKeywordTerms(
            words,
            connection,
            signal
          );
          tokens = tokenized;
          const indexed = [
            ...new Set(
              words.flatMap((word) => tokenized.get(word)?.queryTerms ?? [])
            ),
          ].slice(0, 900);
          if (!indexed.length) return [];
          const rows = await this.all<{ term: string; doc: number }>(
            `SELECT term, doc FROM smart_plot_terms
             WHERE col = 'overview' AND term IN (${indexed.map(() => '?').join(',')}) AND doc >= ?`,
            [...indexed, minimum],
            connection
          );
          const counts = new Map(rows.map(({ term, doc }) => [term, doc]));
          candidates = words
            .flatMap((word) => {
              const parts = tokenized.get(word)?.queryTerms ?? [];
              if (!parts.length || parts.some((part) => !counts.has(part)))
                return [];
              const count = Math.min(...parts.map((part) => counts.get(part)!));
              // Common fragments do not imply a common combined word.
              return count <= maximum || parts.length > 1
                ? [{ word, count: Math.min(count, maximum) }]
                : [];
            })
            .sort((a, b) => a.count - b.count || (a.word < b.word ? -1 : 1))
            .map(({ word }) => word);
        } else {
          const frequencies = await this.all<{ term: string }>(
            `SELECT term FROM smart_plot_terms
       WHERE col = 'overview' AND term IN (${words.map(() => '?').join(',')})
         AND doc BETWEEN ? AND ?
       ORDER BY doc, term`,
            [...words, minimum, maximum],
            connection
          );
          candidates = frequencies.map(({ term }) => term);
        }
        // Plural variants remain searchable, but do not consume separate
        // premise slots or count twice as independent shared concepts.
        const concepts = new Set<string>();
        const terms = candidates.filter((word) => {
          const key = concept(word);
          if (!concepts.has(key) && concepts.size >= 9) return false;
          concepts.add(key);
          return true;
        });
        if (concepts.size < 2) return [];
        const splitTerms = terms.some(
          (word) => (tokens?.get(word)?.queryTerms.length ?? 0) > 1
        );
        signal?.throwIfAborted();
        const { clauses, values } = metadataConditions(filters);
        const filtered = Object.values(filters).some(
          (value) => value !== undefined
        );
        const metadata = [
          'd.source = ?',
          `d.voteCount >= ${minRelatedPlotVotes}`,
          ...clauses,
        ].join(' AND ');
        const matches: SmartMatch[] = [];
        const initialWindow = filtered ? 72 : 320;
        // Only split words need a larger window to get past fragment matches.
        const maxScanned = splitTerms ? 8192 : initialWindow;
        let seen = 0;
        for (let offset = 0; offset < maxScanned; ) {
          signal?.throwIfAborted();
          const pageSize = offset ? maxScanned - offset : initialWindow;
          const expression = `overview : (${ftsTerms(terms)})`;
          const rows = await this.all<{ document: string }>(
            filtered
              ? `WITH ranked AS MATERIALIZED (
             SELECT smart_fts.rowid AS id, bm25(smart_fts, 0.0, 1.0) AS rank
             FROM smart_fts CROSS JOIN smart_documents d ${metadataIndex}
               ON d.id = smart_fts.rowid
             WHERE smart_fts MATCH ? AND ${metadata} AND d.voteCount >= ${minRelatedKeywordVotes}
             ORDER BY rank, id LIMIT ? OFFSET ?
           )
           SELECT d.document FROM ranked r CROSS JOIN smart_documents d ON d.id = r.id
           ORDER BY r.rank, r.id`
              : metadataIndex
                ? `WITH ranked AS MATERIALIZED (
             SELECT rowid AS id, bm25(smart_fts, 0.0, 1.0) AS rank
             FROM smart_fts WHERE smart_fts MATCH ? ORDER BY rank, id LIMIT ? OFFSET ?
           ), shortlist AS MATERIALIZED (
             SELECT r.id, r.rank FROM ranked r CROSS JOIN smart_documents d ${metadataIndex}
               ON d.id = r.id
             WHERE ${metadata} AND d.voteCount >= ${minRelatedKeywordVotes}
             ORDER BY r.rank, r.id LIMIT ?
           )
           SELECT d.document FROM shortlist r CROSS JOIN smart_documents d ON d.id = r.id
           ORDER BY r.rank, r.id`
                : `WITH ranked AS MATERIALIZED (
             SELECT rowid AS id, bm25(smart_fts, 0.0, 1.0) AS rank
             FROM smart_fts WHERE smart_fts MATCH ? ORDER BY rank, id LIMIT ? OFFSET ?
           )
           SELECT d.document FROM ranked r CROSS JOIN smart_documents d ON d.id = r.id
           WHERE ${metadata} ORDER BY r.rank, r.id LIMIT ?`,
            filtered
              ? [expression, seed.source, ...values, pageSize, offset]
              : [
                  expression,
                  pageSize,
                  offset,
                  seed.source,
                  ...values,
                  splitTerms ? pageSize : 72,
                ],
            connection
          );
          for (const [rank, { document }] of rows.entries()) {
            const item = JSON.parse(document) as SmartDocument;
            if (
              item.sourceId === seed.sourceId &&
              item.mediaType === seed.mediaType
            )
              continue;
            const synopsis = new Set(wordsIn(foldText(item.overview)));
            const shared = new Set(
              terms.filter((term) => synopsis.has(term)).map(concept)
            ).size;
            if (shared >= 2)
              matches.push({
                document: item,
                score:
                  Math.min(1, shared / 3) /
                  (1 + (splitTerms ? matches.length : seen + rank) / 30),
              });
            if (matches.length >= 16) break;
          }
          seen += rows.length;
          if (!splitTerms || matches.length >= 16) break;
          if (filtered && rows.length < pageSize) break;
          offset += pageSize;
        }
        return matches.slice(0, 16);
      },
      signal,
      true
    );
  }

  private get textMetadataIndex() {
    return this.textMetadataAvailable ? 'INDEXED BY smart_text_metadata' : '';
  }

  private get relatedMetadataIndex(): string {
    return this.relatedMetadataAvailable
      ? 'INDEXED BY smart_related_metadata'
      : '';
  }

  private async tokenizeKeywordTerms(
    terms: string[],
    connection: sqlite3.Database,
    signal?: AbortSignal
  ): Promise<Map<string, { stems: string[]; queryTerms: string[] }>> {
    const previous = this.keywordTokenization;
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A cancelled waiter must not let the next operation overtake the one
    // that still owns the shared temporary tables.
    this.keywordTokenization = previous.then(() => current);
    let abortWait: (() => void) | undefined;
    try {
      if (signal) {
        signal.throwIfAborted();
        const aborted = new Promise<never>((_, reject) => {
          abortWait = () => reject(signal.reason);
          signal.addEventListener('abort', abortWait, { once: true });
        });
        await Promise.race([previous, aborted]);
      } else await previous;
      signal?.throwIfAborted();
      await this.run(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.smart_keyword_tokenizer
         USING fts5(token, tokenize='porter unicode61 remove_diacritics 2')`,
        [],
        connection
      );
      await this.run(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.smart_keyword_token_instances
         USING fts5vocab('temp', 'smart_keyword_tokenizer', 'instance')`,
        [],
        connection
      );
      await this.run(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.smart_keyword_query_tokenizer
         USING fts5(token, tokenize='unicode61 remove_diacritics 2')`,
        [],
        connection
      );
      await this.run(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.smart_keyword_query_instances
         USING fts5vocab('temp', 'smart_keyword_query_tokenizer', 'instance')`,
        [],
        connection
      );
      await this.run(
        'DELETE FROM temp.smart_keyword_tokenizer',
        [],
        connection
      );
      await this.run(
        'DELETE FROM temp.smart_keyword_query_tokenizer',
        [],
        connection
      );
      const values = terms.flatMap((term, index) => [index + 1, term]);
      const placeholders = terms.map(() => '(?, ?)').join(',');
      await this.run(
        `INSERT INTO temp.smart_keyword_tokenizer(rowid, token) VALUES ${placeholders}`,
        values,
        connection
      );
      await this.run(
        `INSERT INTO temp.smart_keyword_query_tokenizer(rowid, token) VALUES ${placeholders}`,
        values,
        connection
      );
      const stems = await this.all<{ doc: number; term: string }>(
        'SELECT doc, term FROM temp.smart_keyword_token_instances ORDER BY doc, offset',
        [],
        connection
      );
      const queryTerms = await this.all<{ doc: number; term: string }>(
        'SELECT doc, term FROM temp.smart_keyword_query_instances ORDER BY doc, offset',
        [],
        connection
      );
      signal?.throwIfAborted();
      const tokens = new Map<
        string,
        { stems: string[]; queryTerms: string[] }
      >();
      for (const [rows, field] of [
        [stems, 'stems'],
        [queryTerms, 'queryTerms'],
      ] as const) {
        for (const { doc, term } of rows) {
          const word = terms[doc - 1];
          const entry = tokens.get(word) ?? { stems: [], queryTerms: [] };
          entry[field].push(term);
          tokens.set(word, entry);
        }
      }
      return tokens;
    } finally {
      if (signal && abortWait) signal.removeEventListener('abort', abortWait);
      release();
    }
  }

  /** Retrieve whole shared themes. Posting terms narrow the read, then exact tags verify it. */
  async searchRelatedKeywords(
    seed: SmartDocument,
    filters: SmartFilters,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    const metadataIndex = this.relatedMetadataIndex;
    return this.readSearch(
      async (connection) => {
        const row = (
          await this.all<{ id: number; keywords: string }>(
            `SELECT d.id, k.keywords FROM smart_documents d JOIN smart_keywords k ON k.rowid = d.id
       WHERE d.source = ? AND d.mediaType = ? AND d.sourceId = ?`,
            [seed.source, seed.mediaType, seed.sourceId],
            connection
          )
        )[0];
        const tagKey = (value: string) => wordsIn(foldText(value)).join(' ');
        const labels = (row?.keywords.split('\n') ?? seed.keywords ?? []).slice(
          0,
          maxKeywords
        );
        const phrases = new Map(
          labels.flatMap((label) => {
            const key = tagKey(label);
            return key.length >= 4 ? [[key, label] as const] : [];
          })
        );
        if (!phrases.size) return [];
        const terms = [
          ...new Set([...phrases.keys()].flatMap((key) => key.split(' '))),
        ].slice(0, 256);
        // fts5vocab exposes indexed tokens after Porter stemming, not the
        // original words. Tokenize with the same SQLite tokenizer before
        // looking up document frequencies so rarity reflects the index.
        const tokens = await this.tokenizeKeywordTerms(
          terms,
          connection,
          signal
        );
        const indexedTerms = [
          ...new Set([...tokens.values()].flatMap(({ stems }) => stems)),
        ].slice(0, 900);
        const frequencies = new Map(
          indexedTerms.length
            ? (
                await this.all<{ term: string; doc: number }>(
                  `SELECT term, doc FROM smart_keyword_terms WHERE term IN (${indexedTerms.map(() => '?').join(',')})`,
                  indexedTerms,
                  connection
                )
              ).map(({ term, doc }) => [term, doc])
            : []
        );
        const themes = [...phrases]
          .map(([key, label]) => {
            const words = [...new Set(key.split(' '))];
            const components = words.map((word) => tokens.get(word));
            if (
              components.some(
                (component) =>
                  !component?.queryTerms.length || !component.stems.length
              )
            )
              return undefined;
            const frequency = Math.min(
              ...components.map((component) => {
                const counts = component!.stems.map(
                  (stem) => frequencies.get(stem) ?? 1200
                );
                // Common fragments do not prove their full combined word
                // is common. Keep it eligible for exact verification.
                return Math.min(
                  ...counts,
                  ...(counts.length > 1 ? [1200] : [])
                );
              })
            );
            // Use frequency as a prior, with a lower ceiling for single words.
            const weight =
              Math.min(
                words.length > 1 ? 0.78 : 0.56,
                Math.max(0, Math.log(6000 / (frequency + 80)) / 6.5)
              ) * (label.includes(',') ? 0.64 : 1);
            return {
              key,
              label,
              words,
              weight,
              queryTerms: [
                ...new Set(
                  components.flatMap((component) => component!.queryTerms)
                ),
              ],
            };
          })
          .filter(
            (theme): theme is NonNullable<typeof theme> =>
              !!theme && theme.weight >= 0.22
          )
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 12);
        if (!themes.length) return [];
        signal?.throwIfAborted();
        const query = themes
          .map(
            ({ queryTerms }) =>
              `(${queryTerms.map((word) => `"${word.replace(/"/g, '""')}"`).join(' AND ')})`
          )
          .join(' OR ');
        const { clauses, values } = metadataConditions(filters);
        const conditions = [
          'smart_keywords MATCH ?',
          'd.source = ?',
          `d.voteCount >= ${minRelatedKeywordVotes}`,
          ...clauses,
        ];
        const verified: {
          id: number;
          voteCount: number;
          score: number;
          topics: string[];
          sharedThemeCount: number;
        }[] = [];
        const batchSize = 1024;
        for (let offset = 0; offset < 8192; ) {
          signal?.throwIfAborted();
          // If the first page consists mostly of partial matches, fetch the
          // remaining bounded window at once instead of reranking it per page.
          const pageSize = offset === 0 ? batchSize : 8192 - offset;
          const rows = await this.all<{
            id: number;
            voteCount: number;
            keywords: string;
          }>(
            `WITH ranked AS MATERIALIZED (
          SELECT smart_keywords.rowid AS id, smart_keywords.rank AS rank, d.voteCount
          FROM smart_keywords CROSS JOIN smart_documents d ${metadataIndex}
            ON d.id = smart_keywords.rowid
          WHERE ${conditions.join(' AND ')}
          ORDER BY rank, smart_keywords.rowid LIMIT ? OFFSET ?
        )
        SELECT r.id, r.voteCount, k.keywords FROM ranked r
        CROSS JOIN smart_keywords k ON k.rowid = r.id
        ORDER BY r.rank, r.id`,
            [query, seed.source, ...values, pageSize, offset],
            connection
          );
          verified.push(
            ...rows.flatMap(({ id, voteCount, keywords }) => {
              if (id === row?.id) return [];
              const tags = new Set(keywords.split('\n').map(tagKey));
              const shared = themes.filter(({ key }) => tags.has(key));
              if (!shared.length) return [];
              const [first, second, third] = shared;
              const score = Math.min(
                1,
                first.weight * 0.72 +
                  (second?.weight ?? 0) * 0.43 +
                  (third?.weight ?? 0) * 0.18
              );
              return [
                {
                  id,
                  voteCount,
                  score,
                  topics: shared
                    .filter(
                      ({ words, label }) =>
                        words.length > 1 && !label.includes(',')
                    )
                    .sort(
                      (a, b) =>
                        Number(/^based on /iu.test(a.label)) -
                        Number(/^based on /iu.test(b.label))
                    )
                    .slice(0, 3)
                    .map(({ label }) => label),
                  sharedThemeCount: shared.filter(
                    ({ label }) =>
                      !/^based on /iu.test(label) && !label.includes(',')
                  ).length,
                },
              ];
            })
          );
          if (rows.length < pageSize || verified.length >= 28) break;
          offset += pageSize;
        }
        const matches = verified
          .sort((a, b) => b.score - a.score || b.voteCount - a.voteCount)
          .slice(0, 28);
        signal?.throwIfAborted();
        if (!matches.length) return [];
        // The FTS pool can contain 1,024 rows. Copy complete cards only for
        // the exact keyword matches that survived verification and reranking.
        const documents = new Map(
          (
            await this.all<{ id: number; document: string }>(
              `SELECT id, document FROM smart_documents WHERE id IN (${matches.map(() => '?').join(',')})`,
              matches.map(({ id }) => id),
              connection
            )
          ).map(({ id, document }) => [
            id,
            JSON.parse(document) as SmartDocument,
          ])
        );
        return matches.flatMap(
          ({ id, score, topics, sharedThemeCount }): SmartMatch[] => {
            const document = documents.get(id);
            return document
              ? [{ document, score, topics, sharedThemeCount }]
              : [];
          }
        );
      },
      signal,
      true
    );
  }

  async searchKeywords(
    query: string,
    filters: SmartFilters = {},
    limit = 60,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    signal?.throwIfAborted();
    const words = plotSearchWords(query);
    limit = Math.min(500, Math.floor(limit));
    if (!(limit > 0) || !words.length) return [];
    const { clauses, values } = metadataConditions(filters);
    const conditions = ['smart_keywords MATCH ?', ...clauses];
    // Prefer multiple matching terms, then FTS rank and audience.
    const token = (word: string): string =>
      foldText(word).replace(/^([a-z]{4,})(?:ing|s)$/u, '$1');
    const terms = [...new Set(words.map(token))];
    return this.readSearch(
      async (connection) => {
        const tokens = await this.tokenizeKeywordTerms(
          words,
          connection,
          signal
        );
        const singleGroups: string[] = [];
        const splitWords: string[] = [];
        const groups = words.flatMap((word) => {
          const parts = tokens.get(word)?.queryTerms ?? [];
          if (!parts.length) return [];
          const prefix = parts.length === 1 && keywordPrefix(word);
          const group = `(${parts.map((part) => `"${part.replace(/"/g, '""')}"${prefix ? '*' : ''}`).join(' AND ')})`;
          if (parts.length === 1) singleGroups.push(group);
          else splitWords.push(foldText(word));
          return [group];
        });
        if (!groups.length) return [];
        type KeywordRow = {
          id: number;
          keywords: string;
          votes: number;
          rank: number;
        };
        const materialize = async (
          rows: KeywordRow[]
        ): Promise<SmartMatch[]> => {
          signal?.throwIfAborted();
          const head = rows
            .map((row) => {
              const keywords = wordsIn(row.keywords).map(token);
              const matches = terms.filter((term) =>
                keywords.some(
                  (keyword) =>
                    keyword === term ||
                    (keywordPrefix(term) && keyword.startsWith(term))
                )
              ).length;
              const audience =
                Math.log1p(Math.min(5000, Math.max(0, row.votes))) /
                Math.log1p(5000);
              return { ...row, matches, audience };
            })
            .sort(
              (a, b) =>
                b.matches - a.matches ||
                a.rank - b.rank ||
                b.audience - a.audience ||
                a.id - b.id
            )
            .slice(0, limit);
          if (!head.length) return [];
          const docs = new Map(
            (
              await this.all<{ id: number; document: string }>(
                `SELECT id, document FROM smart_documents WHERE id IN (${head.map(() => '?').join(',')})`,
                head.map(({ id }) => id),
                connection
              )
            ).map(({ id, document }) => [
              id,
              JSON.parse(document) as SmartDocument,
            ])
          );
          signal?.throwIfAborted();
          return head.flatMap(
            ({ id, matches, audience, keywords }): SmartMatch[] => {
              const document = docs.get(id);
              return document
                ? [
                    {
                      document: {
                        ...document,
                        keywords: keywords ? keywords.split('\n') : [],
                      },
                      score: matches + 0.15 * audience,
                      methods: ['tmdb-keyword'],
                    },
                  ]
                : [];
            }
          );
        };
        const batchSize = Math.max(splitWords.length ? 256 : 100, limit * 4);
        const maxScanned = splitWords.length
          ? Math.min(16000, Math.max(2048, batchSize * 8))
          : batchSize;
        const accepted: KeywordRow[] = [];
        for (let offset = 0; offset < maxScanned; ) {
          signal?.throwIfAborted();
          const pageSize = offset === 0 ? batchSize : maxScanned - offset;
          const found = await this.all<KeywordRow>(
            `WITH ranked AS MATERIALIZED (
        SELECT smart_keywords.rowid AS id, smart_keywords.rank AS rank, d.voteCount AS votes
        FROM smart_keywords CROSS JOIN smart_documents d ${this.textMetadataIndex} ON d.id = smart_keywords.rowid
        WHERE ${conditions.join(' AND ')} ORDER BY smart_keywords.rank, smart_keywords.rowid LIMIT ? OFFSET ?
      )
      SELECT r.id, r.rank, r.votes, k.keywords
      FROM ranked r CROSS JOIN smart_keywords k ON k.rowid = r.id
      ORDER BY r.rank, r.id`,
            [groups.join(' OR '), ...values, pageSize, offset],
            connection
          );
          if (!splitWords.length) return materialize(found);
          if (!found.length) break;
          signal?.throwIfAborted();
          const singleMatches = singleGroups.length
            ? await this.all<{ id: number }>(
                `SELECT rowid AS id FROM smart_keywords
             WHERE smart_keywords MATCH ? AND rowid IN (SELECT value FROM json_each(?))`,
                [
                  singleGroups.join(' OR '),
                  JSON.stringify(found.map(({ id }) => id)),
                ],
                connection
              )
            : [];
          const singleIds = new Set(singleMatches.map(({ id }) => id));
          accepted.push(
            ...found.filter(({ id, keywords }) => {
              if (singleIds.has(id)) return true;
              const originalWords = new Set(wordsIn(foldText(keywords)));
              return splitWords.some((word) => originalWords.has(word));
            })
          );
          if (found.length < pageSize || accepted.length >= batchSize) break;
          offset += pageSize;
        }
        return materialize(accepted);
      },
      signal,
      true
    );
  }

  /** Retrieve candidates with the requested catalog labels, including spelling variants. */
  async searchCatalogTags(
    tags: readonly string[],
    filters: SmartFilters,
    signal?: AbortSignal,
    limit = 100
  ): Promise<SmartMatch[]> {
    const labels = new Map(
      tags.map((tag, index) => [catalogTagKey(tag), index] as const)
    );
    const terms = new Set<string>();
    for (const tag of tags) {
      const words = wordsIn(foldText(tag));
      if (!words.length) continue;
      const joined = words.join('');
      const forms = [words, [joined]];
      // The public catalog uses compact, spaced and hyphenated tag spellings.
      // Retrieve possible word boundaries and verify the whole tag below.
      if (words.length === 1 && /^[a-z]{8,24}$/u.test(joined)) {
        for (let split = 3; split <= joined.length - 3; split++)
          forms.push([joined.slice(0, split), joined.slice(split)]);
      }
      for (const parts of forms)
        terms.add(`(${parts.map((word) => ftsTerms([word])).join(' AND ')})`);
    }
    if (!terms.size) return [];
    const { clauses, values } = metadataConditions(filters);
    return this.readSearch(async (connection) => {
      const rows = await this.all<{
        id: number;
        keywords: string;
        votes: number;
      }>(
        `SELECT d.id, smart_keywords.keywords, d.voteCount AS votes
          FROM smart_keywords CROSS JOIN smart_documents d ON d.id = smart_keywords.rowid
          WHERE ${['smart_keywords MATCH ?', ...clauses].join(' AND ')}
          ORDER BY votes DESC, d.id`,
        [[...terms].join(' OR '), ...values],
        connection
      );
      signal?.throwIfAborted();
      const frequencies = new Map<string, number>();
      const hits = rows.flatMap(({ id, keywords, votes }) => {
        const matched = new Map<string, string>();
        for (const tag of keywords.split('\n')) {
          const key = catalogTagKey(tag);
          if (labels.has(key)) matched.set(key, tag);
        }
        if (!matched.size) return [];
        for (const key of matched.keys())
          frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
        return [{ id, votes, matched }];
      });
      const seen = new Map<string, number>();
      const ranked = hits
        .flatMap(({ id, votes, matched }) => {
          let score = 0;
          let include = false;
          for (const key of matched.keys()) {
            const count = (seen.get(key) ?? 0) + 1;
            seen.set(key, count);
            if (count <= (tags.length === 1 ? limit : 65)) include = true;
            const rarity = Math.max(
              0.35,
              Math.min(
                1,
                Math.log(65000 / ((frequencies.get(key) ?? 0) + 1)) / 8
              )
            );
            score += rarity / (1 + (labels.get(key) ?? 0) / 5);
          }
          if (!include) return [];
          return [{ id, votes, score: Math.min(2.5, score) }];
        })
        .sort((a, b) => b.score - a.score || b.votes - a.votes || a.id - b.id)
        .slice(0, limit);
      const [matches] = await this.loadDenseDocuments([ranked], connection);
      return matches.map((match) => ({ ...match, methods: ['tmdb-keyword'] }));
    }, signal);
  }

  async nextKeywordEnrichment(
    source: string,
    limit: number,
    preferred: readonly Pick<SmartDocument, 'mediaType' | 'sourceId'>[] = []
  ): Promise<{ id: number; mediaType: SmartMediaType; sourceId: string }[]> {
    limit = Math.min(128, Math.floor(limit));
    if (!(limit > 0)) return [];
    return this.read(
      async (connection) => {
        type Entry = {
          id: number;
          mediaType: SmartMediaType;
          sourceId: string;
        };
        const priority = preferred.length
          ? await this.all<Entry>(
              `SELECT d.id, d.mediaType, d.sourceId
             FROM json_each(?) w CROSS JOIN smart_documents d
               ON d.source = ? AND d.mediaType = json_extract(w.value, '$.mediaType')
               AND d.sourceId = json_extract(w.value, '$.sourceId')
             WHERE NOT EXISTS (SELECT 1 FROM smart_keywords k WHERE k.rowid = d.id)
             ORDER BY w.key LIMIT ?`,
              [JSON.stringify(preferred), source, limit],
              connection
            )
          : [];
        if (priority.length === limit) return priority;
        const regular = await this.all<Entry>(
          `SELECT d.id, d.mediaType, d.sourceId
        FROM smart_documents d INDEXED BY smart_keyword_enrichment
        WHERE d.source = ? AND d.voteCount >= ${minKeywordEnrichmentVotes}
        AND NOT EXISTS (SELECT 1 FROM smart_keywords k WHERE k.rowid = d.id)
        AND d.id NOT IN (SELECT value FROM json_each(?))
        ORDER BY d.voteCount DESC, d.id LIMIT ?`,
          [
            source,
            JSON.stringify(priority.map(({ id }) => id)),
            limit - priority.length,
          ],
          connection
        );
        return [...priority, ...regular];
      },
      false,
      true
    );
  }

  async setKeywords(
    source: string,
    mediaType: SmartMediaType,
    sourceId: string,
    keywords: string[],
    onlyMissing = false
  ): Promise<void> {
    const text = keywords
      .slice(0, maxKeywords)
      .map((keyword) => Array.from(keyword).slice(0, maxKeywordLength).join(''))
      .join('\n');
    await this.run(
      `INSERT INTO smart_keyword_inputs(id, keywords)
      SELECT d.id, ? FROM smart_documents d
      WHERE d.source = ? AND d.mediaType = ? AND d.sourceId = ?
        AND (SELECT keywords FROM smart_keywords WHERE rowid = d.id) IS ${onlyMissing ? 'NULL' : 'NOT ?'}`,
      onlyMissing
        ? [text, source, mediaType, sourceId]
        : [text, source, mediaType, sourceId, text]
    );
  }

  private async installCatalogTagSnapshot(): Promise<void> {
    const installed = await this.all(
      "SELECT 1 FROM sqlite_schema WHERE name = 'smart_tag_vector_delete'"
    );
    if (installed.length) return;
    const advance = `UPDATE smart_state SET value = lower(hex(randomblob(16)))
      WHERE key = 'catalogTagRevision';`;
    const tagged = (row: string) =>
      `EXISTS (SELECT 1 FROM smart_keywords WHERE rowid = ${row}.id AND keywords != '')`;
    try {
      await new Promise<void>((resolve, reject) => {
        this.db.exec(
          `BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS smart_tag_snapshot (
          id INTEGER PRIMARY KEY CHECK(id = 1), format TEXT NOT NULL,
          revision TEXT NOT NULL, data BLOB NOT NULL
        );
        INSERT OR IGNORE INTO smart_state(key, value)
          VALUES ('catalogTagRevision', lower(hex(randomblob(16))));
        CREATE TABLE IF NOT EXISTS smart_keyword_inputs (
          id INTEGER PRIMARY KEY, keywords TEXT NOT NULL
        );
        -- FTS virtual tables cannot have triggers of their own. Use a single
        -- statement to publish changes from keyword enrichment and advance the revision.
        CREATE TRIGGER IF NOT EXISTS smart_keyword_inputs_insert
        AFTER INSERT ON smart_keyword_inputs BEGIN
          UPDATE smart_state SET value = lower(hex(randomblob(16)))
          WHERE key = 'catalogTagRevision' AND (new.keywords != '' OR ${tagged('new')});
          INSERT OR REPLACE INTO smart_keywords(rowid, keywords) VALUES (new.id, new.keywords);
          DELETE FROM smart_keyword_inputs WHERE id = new.id;
        END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_document_insert
        AFTER INSERT ON smart_documents
        WHEN json_type(new.document, '$.keywords') = 'array'
          AND ${storedKeywords('new.document')} != ''
        BEGIN ${advance} END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_document_delete
        BEFORE DELETE ON smart_documents WHEN ${tagged('old')}
        BEGIN ${advance} END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_document_update
        BEFORE UPDATE ON smart_documents
        WHEN (
          json_type(new.document, '$.keywords') = 'array'
          AND COALESCE((SELECT keywords FROM smart_keywords WHERE rowid = old.id), '')
            IS NOT ${storedKeywords('new.document')}
        ) OR (
          ${tagged('old')} AND (
            old.id IS NOT new.id OR old.source IS NOT new.source
            OR old.sourceId IS NOT new.sourceId OR old.mediaType IS NOT new.mediaType
            OR old.language IS NOT new.language OR old.year IS NOT new.year
            OR old.voteAverage IS NOT new.voteAverage OR old.voteCount IS NOT new.voteCount
            OR old.genres IS NOT new.genres
          )
        )
        BEGIN ${advance} END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_vector_insert
        AFTER INSERT ON smart_vectors WHEN ${tagged('new')}
        BEGIN ${advance} END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_vector_update
        AFTER UPDATE OF vector ON smart_vectors
        WHEN old.vector IS NOT new.vector AND ${tagged('new')}
        BEGIN ${advance} END;
        CREATE TRIGGER IF NOT EXISTS smart_tag_vector_delete
        AFTER DELETE ON smart_vectors WHEN ${tagged('old')}
        BEGIN ${advance} END;
        COMMIT;`,
          (error) => (error ? reject(error) : resolve())
        );
      });
    } catch (error) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  async catalogTagRevision(signal?: AbortSignal): Promise<string> {
    const [row] = await this.readSearchRows<{ value: string }>(
      "SELECT value FROM smart_state WHERE key = 'catalogTagRevision'",
      [],
      signal
    );
    return row.value;
  }

  async readCatalogTagSnapshot(
    format: string,
    signal: AbortSignal,
    legacyFormat = format
  ) {
    const [row] = await this.readSearch(
      (connection) =>
        this.all<{ format: string; revision: string; data: Buffer }>(
          'SELECT format, revision, data FROM smart_tag_snapshot WHERE id = 1 AND format IN (?, ?)',
          [format, legacyFormat],
          connection
        ),
      signal,
      false,
      false
    );
    return row;
  }

  async publishCatalogTagSnapshot(
    format: string,
    revision: string,
    data: Buffer,
    signal: AbortSignal
  ): Promise<boolean> {
    signal.throwIfAborted();
    return (
      (await this.run(
        `INSERT INTO smart_tag_snapshot(id, format, revision, data)
        SELECT 1, ?, value, ? FROM smart_state
        WHERE key = 'catalogTagRevision' AND value = ?
        ON CONFLICT(id) DO UPDATE SET
          format = excluded.format, revision = excluded.revision, data = excluded.data`,
        [format, data, revision]
      )) !== 0
    );
  }

  async catalogTagRows(signal: AbortSignal) {
    type CatalogTagRow = Pick<
      SmartDocument,
      | 'source'
      | 'sourceId'
      | 'mediaType'
      | 'originalLanguage'
      | 'year'
      | 'voteCount'
      | 'voteAverage'
    > & {
      id: number;
      keywords: string;
      synopsis: Buffer | null;
      genres: string;
    };
    // The global tag refresh scatters reads over synopsis vectors. Use an
    // unmapped one-shot reader so these pages do not stay mapped on request readers.
    return this.readSearch(
      async (connection) => {
        const [revision] = await this.all<{ value: string }>(
          "SELECT value FROM smart_state WHERE key = 'catalogTagRevision'",
          [],
          connection
        );
        const rows = await this.all<CatalogTagRow>(
          `SELECT d.id, d.source, d.sourceId, d.mediaType, d.language AS originalLanguage,
        d.year, d.voteCount, d.voteAverage, d.genres, k.keywords, v.vector AS synopsis
      FROM smart_keywords k CROSS JOIN smart_documents d ON d.id = k.rowid
      LEFT JOIN smart_vectors v ON v.id = d.id
      WHERE k.keywords != '' ORDER BY d.voteCount DESC, d.id LIMIT ?`,
          [maxCatalogTagDocuments],
          connection
        );
        return { rows, revision: revision.value };
      },
      signal,
      true,
      false
    );
  }

  async catalogTagEmbeddings(signal: AbortSignal) {
    const rows = await this.readSearchRows<{ label: string; vector: Buffer }>(
      'SELECT label, vector FROM smart_tag_embeddings_v1',
      [],
      signal
    );
    return new Map(rows.map(({ label, vector }) => [label, vector]));
  }

  async saveCatalogTagEmbeddings(
    entries: readonly (readonly [string, Buffer])[],
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    if (!entries.length) return;
    await this.run(
      `INSERT OR IGNORE INTO smart_tag_embeddings_v1 (label, vector)
      VALUES ${entries.map(() => '(?, ?)').join(', ')}`,
      entries.flatMap(([label, vector]) => [label, vector])
    );
  }

  async pruneCatalogTagEmbeddings(
    labels: readonly string[],
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    await this.run(
      'DELETE FROM smart_tag_embeddings_v1 WHERE label NOT IN (SELECT value FROM json_each(?))',
      [JSON.stringify(labels)]
    );
  }

  async loadCatalogTagMatches(
    hits: (Pick<SmartDocument, 'source' | 'sourceId' | 'mediaType'> & {
      id: number;
      score: number;
      relevanceScore: number;
    })[],
    filters: SmartFilters,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    signal?.throwIfAborted();
    if (!hits.length) return [];
    const { clauses, values } = metadataConditions(filters);
    const rows = await this.readSearchRows<
      Pick<Row, 'id' | 'document'> & { keywords: string }
    >(
      `SELECT d.id, d.document, k.keywords
      FROM smart_documents d CROSS JOIN smart_keywords k ON k.rowid = d.id
      WHERE ${[`d.id IN (${hits.map(() => '?').join(', ')})`, "k.keywords != ''", ...clauses].join(' AND ')}`,
      [...hits.map(({ id }) => id), ...values],
      signal
    );
    const documents = new Map(
      rows.map(({ id, document, keywords }) => [
        id,
        {
          ...(JSON.parse(document) as SmartDocument),
          keywords: keywords.split('\n'),
        },
      ])
    );
    return hits.flatMap((hit) => {
      const document = documents.get(hit.id);
      if (
        !document ||
        document.source !== hit.source ||
        document.sourceId !== hit.sourceId ||
        document.mediaType !== hit.mediaType
      )
        return [];
      return [
        {
          document,
          score: hit.score,
          relevanceScore: hit.relevanceScore,
          methods: ['tmdb-keyword'],
        },
      ];
    });
  }

  /** Apply authoritative keyword sidecars to a bounded set of candidates. */
  async hydrateKeywords(
    documents: SmartDocument[],
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!documents.length) return;
    const identity = (
      document: Pick<SmartDocument, 'source' | 'mediaType' | 'sourceId'>
    ) =>
      JSON.stringify([document.source, document.mediaType, document.sourceId]);
    const unique = [
      ...new Map(documents.map((doc) => [identity(doc), doc])).values(),
    ];
    const hydrated = await this.readSearch(
      async (connection) => {
        const result = new Map<string, string[]>();
        // Limit parameters and read only identities the ranker already selected.
        for (let offset = 0; offset < unique.length; offset += 250) {
          signal?.throwIfAborted();
          const batch = unique.slice(offset, offset + 250);
          const rows = await this.all<{
            source: string;
            mediaType: SmartMediaType;
            sourceId: string;
            keywords: string;
          }>(
            `WITH wanted(source, mediaType, sourceId) AS (VALUES ${batch.map(() => '(?, ?, ?)').join(', ')})
          SELECT w.source, w.mediaType, w.sourceId, k.keywords
          FROM wanted w CROSS JOIN smart_documents d
            ON d.source = w.source AND d.mediaType = w.mediaType AND d.sourceId = w.sourceId
          CROSS JOIN smart_keywords k ON k.rowid = d.id`,
            batch.flatMap(({ source, mediaType, sourceId }) => [
              source,
              mediaType,
              sourceId,
            ]),
            connection
          );
          for (const row of rows)
            result.set(
              identity(row),
              row.keywords ? row.keywords.split('\n') : []
            );
        }
        return result;
      },
      signal,
      true
    );
    signal?.throwIfAborted();
    for (const document of documents) {
      const keywords = hydrated.get(identity(document));
      if (keywords) document.keywords = [...keywords];
    }
  }

  async getState(key: string): Promise<string | undefined> {
    return (
      await this.all<{ value: string }>(
        'SELECT value FROM smart_state WHERE key = ?',
        [key]
      )
    )[0]?.value;
  }
  async setState(key: string, value: string): Promise<void> {
    await this.setStates({ [key]: value });
  }
  async setStates(state: Record<string, string>): Promise<void> {
    const entries = Object.entries(state);
    await this.run(
      `INSERT INTO smart_state(key, value) VALUES ${entries.map(() => '(?, ?)').join(', ')}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE smart_state.value != excluded.value`,
      entries.flat()
    );
  }

  async catalogDiscoveryCandidates(source: string, filters: SmartFilters) {
    const { clauses, values } = metadataConditions(filters);
    // Bound the audience-ranked pool before applying the cold-start score in
    // the ranker. Sampling each format and locale prevents a global vote
    // cutoff from excluding smaller markets before ranking begins.
    return this.read(async (connection) => {
      const limit = 120;
      const candidates = (minimumVotes: number) =>
        this.all<{ document: string }>(
          `SELECT d.document FROM smart_documents d
         WHERE d.source = ? AND d.voteCount >= ${minimumVotes}
           ${clauses.map((clause) => `AND ${clause}`).join(' ')}
         ORDER BY d.voteCount DESC, d.id LIMIT ?`,
          [source, ...values, limit],
          connection
        );
      const established = await candidates(minKeywordEnrichmentVotes);
      const rows = established.length >= 20 ? established : await candidates(0);
      return rows.map(({ document }) => JSON.parse(document) as SmartDocument);
    });
  }

  async catalogRecommendationLists(prefix: string, refreshedAfter: number) {
    return this.read((connection) =>
      this.all<{ key: string; value: string }>(
        `SELECT key, value FROM smart_state WHERE key >= ? AND key < ?
         AND CASE WHEN json_valid(value)
           THEN json_extract(value, '$.refreshedAt') > ?
           ELSE 0 END`,
        [prefix, `${prefix}\uffff`, refreshedAfter],
        connection
      )
    );
  }

  async catalogRecommendationSeeds(
    source: string,
    mediaType: SmartMediaType,
    keyPrefix: string,
    refreshedBefore: number,
    limit: number
  ): Promise<string[]> {
    // Filter the fixed catalog cohort before applying freshness. Otherwise
    // every successful fetch would let another low-ranked title into scope.
    const rows = await this.read((connection) =>
      this.all<{ sourceId: string }>(
        `WITH cohort AS MATERIALIZED (
          SELECT d.id, d.sourceId, d.voteCount
          FROM smart_documents d INDEXED BY smart_keyword_enrichment
          WHERE d.source = ? AND d.mediaType = ?
            AND d.voteCount >= ${minKeywordEnrichmentVotes}
          ORDER BY d.voteCount DESC, d.id LIMIT 1000
        ), language_rank AS MATERIALIZED (
          SELECT d.id, d.sourceId, d.voteCount, row_number() OVER (
            PARTITION BY d.language ORDER BY d.voteCount DESC, d.id
          ) AS position
          FROM smart_documents d INDEXED BY smart_keyword_enrichment
          WHERE d.source = ? AND d.mediaType = ?
            AND d.voteCount >= ${minKeywordEnrichmentVotes} AND d.language <> ''
        ), alternate AS MATERIALIZED (
          SELECT id, sourceId, voteCount FROM language_rank
          WHERE position <= 32 AND id NOT IN (SELECT id FROM cohort)
          ORDER BY position, voteCount DESC, id LIMIT 480
        ), due AS (
          SELECT c.*, CASE WHEN json_valid(s.value)
            THEN COALESCE(CAST(json_extract(s.value, '$.refreshedAt') AS INTEGER), 0)
            ELSE 0 END AS refreshedAt
          FROM (
            SELECT *, 0 AS alternate FROM cohort
            UNION ALL
            SELECT *, 1 AS alternate FROM alternate
          ) c LEFT JOIN smart_state s ON s.key = ? || c.sourceId
        )
        SELECT sourceId FROM due WHERE refreshedAt <= ?
        ORDER BY refreshedAt, alternate, voteCount DESC, id LIMIT ?`,
        [
          source,
          mediaType,
          source,
          mediaType,
          keyPrefix,
          refreshedBefore,
          limit,
        ],
        connection
      )
    );
    return rows.map(({ sourceId }) => sourceId);
  }

  async pruneCatalogRecommendations(
    keyPrefix: string,
    refreshedBefore: number
  ): Promise<void> {
    await this.run(
      `DELETE FROM smart_state WHERE substr(key, 1, ?) = ?
        AND CASE WHEN json_valid(value)
          THEN COALESCE(CAST(json_extract(value, '$.refreshedAt') AS INTEGER), 0)
          ELSE 0 END <= ?`,
      [keyPrefix.length, keyPrefix, refreshedBefore]
    );
  }

  async existing(
    source: string,
    type: SmartMediaType,
    ids: string[]
  ): Promise<Map<string, { hash: string; vector: Buffer }>> {
    if (!ids.length) return new Map();
    const rows = await this.all<{
      sourceId: string;
      hash: string;
      vector: Buffer;
    }>(
      `SELECT d.sourceId, d.hash, v.vector FROM smart_documents d JOIN smart_vectors v ON v.id = d.id WHERE d.source = ? AND d.mediaType = ? AND d.sourceId IN (${ids.map(() => '?').join(',')})`,
      [source, type, ...ids]
    );
    return new Map(
      rows.map((row) => [row.sourceId, { hash: row.hash, vector: row.vector }])
    );
  }
  async upsert(document: SmartDocument, vector: Buffer): Promise<void> {
    return this.upsertBatch([{ document, vector }]);
  }
  async upsertBatch(
    items: { document: SmartDocument; vector: Buffer; hash?: string }[]
  ): Promise<void> {
    if (!items.length) return;
    // The final occurrence wins, as with sequential SQLite upserts. Filtering
    // unchanged rows before applying the batch must not discard that value.
    const unique = [
      ...new Map(
        items.map((item) => [
          JSON.stringify([
            item.document.source,
            item.document.mediaType,
            item.document.sourceId,
          ]),
          item,
        ])
      ).values(),
    ];
    const values = unique
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(',');
    const params = unique.flatMap(({ document, vector, hash }) => [
      document.source,
      document.sourceId,
      document.mediaType,
      document.originalLanguage,
      document.year,
      document.voteAverage,
      document.voteCount,
      JSON.stringify(document.genreIds),
      hash ?? documentHash(document),
      vector,
      JSON.stringify(document),
    ]);
    await this.run(
      `WITH incoming(source, sourceId, mediaType, language, year, voteAverage, voteCount, genres, hash, vector, document) AS (VALUES ${values}),
      enriched AS (
        SELECT i.source, i.sourceId, i.mediaType, i.language, i.year, i.voteAverage, i.voteCount, i.genres, i.hash, i.vector,
          CASE WHEN json_type(i.document, '$.runtime') IS NULL AND json_type(d.document, '$.runtime') IS NOT NULL
            THEN json_set(i.document, '$.runtime', json_extract(d.document, '$.runtime'))
            ELSE i.document END AS document,
          d.id AS previousId, d.hash AS previousHash, d.document AS previousDocument
        FROM incoming i LEFT JOIN smart_documents d
          ON d.source=i.source AND d.sourceId=i.sourceId AND d.mediaType=i.mediaType
      )
      INSERT INTO smart_vector_inputs(source, sourceId, mediaType, language, year, voteAverage, voteCount, genres, hash, vector, document)
      SELECT i.source, i.sourceId, i.mediaType, i.language, i.year, i.voteAverage, i.voteCount, i.genres, i.hash, i.vector, i.document
      FROM enriched i
      WHERE i.previousId IS NULL OR i.previousHash != i.hash OR i.previousDocument != i.document
        OR (json_type(i.document, '$.keywords') = 'array'
          AND (SELECT keywords FROM smart_keywords WHERE rowid = i.previousId)
            IS NOT ${storedKeywords('i.document')})`,
      params
    );
  }
  async remove(
    source: string,
    type: SmartMediaType,
    id: string
  ): Promise<void> {
    await this.removeBatch(source, type, [id]);
  }
  async removeBatch(
    source: string,
    type: SmartMediaType,
    ids: string[]
  ): Promise<void> {
    if (!ids.length) return;
    await this.run(
      `DELETE FROM smart_documents WHERE source = ? AND mediaType = ?
        AND sourceId IN (${ids.map(() => '?').join(',')})`,
      [source, type, ...ids]
    );
  }
  private async countLexical(): Promise<number> {
    return (
      await this.all<{ n: number }>(
        'SELECT count(*) AS n FROM smart_fts_docsize'
      )
    )[0].n;
  }

  async count(connection = this.db): Promise<number> {
    const [stored] = await this.all<{ n: number }>(
      "SELECT CAST(value AS INTEGER) AS n FROM smart_state WHERE key = 'catalogDocumentCount'",
      [],
      connection
    );
    const count =
      stored?.n ??
      (
        await this.all<{ n: number }>(
          'SELECT count(*) AS n FROM smart_documents',
          [],
          connection
        )
      )[0].n;
    if (connection === this.db) {
      this.lexicalTotal = count;
      if (this.lexicalComplete) this.lexicalCount = count;
    }
    return count;
  }
  async find(
    source: string,
    type: SmartMediaType,
    id: string
  ): Promise<{ document: SmartDocument; vector: Buffer } | undefined> {
    return (await this.findSeeds(source, [{ type, id }]))[0];
  }

  async findSeeds(
    source: string,
    seeds: readonly { type: SmartMediaType; id: string }[]
  ): Promise<({ document: SmartDocument; vector: Buffer } | undefined)[]> {
    if (!seeds.length) return [];
    const rows = await this.all<{
      position: number;
      document: string;
      vector: Buffer;
      keywords: string | null;
    }>(
      `WITH wanted(position, mediaType, sourceId) AS (VALUES ${seeds.map(() => '(?, ?, ?)').join(', ')})
       SELECT w.position, d.document, v.vector, k.keywords
       FROM wanted w CROSS JOIN smart_documents d
         ON d.source = ? AND d.mediaType = w.mediaType AND d.sourceId = w.sourceId
       JOIN smart_vectors v ON v.id = d.id
       LEFT JOIN smart_keywords k ON k.rowid = d.id`,
      [...seeds.flatMap(({ type, id }, index) => [index, type, id]), source]
    );
    const indexed: ({ document: SmartDocument; vector: Buffer } | undefined)[] =
      Array.from({ length: seeds.length });
    for (const { position, document: raw, vector, keywords } of rows) {
      const document = JSON.parse(raw) as SmartDocument;
      // Enrichment updates keywords independently of the embedding.
      if (keywords !== null)
        document.keywords = keywords ? keywords.split('\n') : [];
      indexed[position] = { document, vector };
    }
    return indexed;
  }

  async findDocuments(
    source: string,
    type: SmartMediaType,
    ids: string[],
    signal?: AbortSignal
  ): Promise<SmartDocument[]> {
    if (!ids.length) return [];
    const rows = await this.readSearchRows<{ document: string }>(
      `SELECT document FROM smart_documents WHERE source = ? AND mediaType = ? AND sourceId IN (${ids.map(() => '?').join(',')})`,
      [source, type, ...ids],
      signal
    );
    return rows.map(({ document }) => JSON.parse(document) as SmartDocument);
  }
  private async loadNativeReader(snapshot: sqlite3.Database): Promise<boolean> {
    const extension = this.vectorExtension;
    if (!extension || !this.canLoadVectorExtension) return false;
    if (!this.nativeReaders.has(snapshot)) {
      try {
        await new Promise<void>((resolve, reject) =>
          snapshot.loadExtension(extension, (error) =>
            error ? reject(error) : resolve()
          )
        );
      } catch {
        // Keep the portable path available on builds without extension support.
        this.canLoadVectorExtension = false;
        return false;
      }
      this.nativeReaders.add(snapshot);
    }
    this.vectorExtensionLoaded = true;
    return true;
  }

  private async readAheadDensePages(reader: sqlite3.Database): Promise<void> {
    // A large catalog's covering vector index can sit past the mmap window.
    // Warm that tail sequentially before SQLite seeks through the B-tree.
    await this.all(
      'SELECT seerr_read_ahead(?, ?)',
      [readMmapBytes, maxDenseReadAheadBytes],
      reader
    ).catch(() => undefined);
  }

  /** Scan independent ranges of the same SQLite snapshot in parallel. */
  private async scanParallel(
    snapshot: sqlite3.Database,
    vectors: readonly Buffer[],
    scanIndex: string,
    conditions: string[],
    params: (string | number)[],
    limit: number,
    signal?: AbortSignal,
    ranking: VectorRanking = 'neighbors',
    packed?: ReturnType<typeof packedVectorFilters>
  ): Promise<DenseHit[][] | undefined> {
    if (
      !this.vectorExtension ||
      !littleEndian ||
      (!packed && this.lexicalTotal < parallelSearchMinDocuments) ||
      !vectors.length ||
      vectors.length > 8 ||
      limit > 1024 ||
      vectors.some((v) => !v.length || v.length !== vectors[0].length) ||
      !(await this.loadNativeReader(snapshot))
    )
      return undefined;
    this.nativeRankedBatch ??=
      (
        await this.all(
          "SELECT 1 FROM pragma_function_list WHERE name = 'seerr_top_batch_ranked'",
          [],
          snapshot
        ).catch(() => [])
      ).length > 0;
    if (!this.nativeRankedBatch) return undefined;
    const { voteColumn, voteTable } = vectorRankings[ranking];
    const headQuery = `SELECT
      (SELECT value FROM smart_state WHERE key='compactEpoch') AS epoch,
      COALESCE((SELECT MAX(seq) FROM smart_neighbor_changes), 0) AS sequence,
      COALESCE((SELECT token FROM smart_neighbor_lineage WHERE seq=(SELECT MAX(seq) FROM smart_neighbor_changes)), '') AS token
      ${packed ? ", (SELECT value FROM smart_state WHERE key='packedVectorGeneration') AS generation" : ''}`;
    type Head = {
      epoch: string;
      sequence: number;
      token: string;
      generation?: string;
    };
    const [head] = await this.all<Head>(headQuery, [], snapshot);
    signal?.throwIfAborted();
    const readers: sqlite3.Database[] = [];
    const interrupt = () => {
      readers.forEach((reader) => reader.interrupt());
      if (packed) snapshot.interrupt();
    };
    signal?.addEventListener('abort', interrupt, { once: true });
    const settle = async <T>(tasks: Promise<T>[]): Promise<T[]> => {
      const results = await Promise.allSettled(tasks);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      return results.map(
        (result) => (result as PromiseFulfilledResult<T>).value
      );
    };
    try {
      const partitions =
        this.lexicalTotal >= parallelSearchMinDocuments ? vectorPartitions : 1;
      for (let i = 0; i < partitions && partitions > 1; i++) {
        const reader = await new Promise<sqlite3.Database>(
          (resolve, reject) => {
            const connection: sqlite3.Database = new sqlite3.Database(
              this.filename,
              sqlite3.OPEN_READONLY,
              (error) => (error ? reject(error) : resolve(connection))
            );
          }
        );
        readers.push(reader);
      }
      await settle(
        readers.map(async (reader) => {
          await new Promise<void>((resolve, reject) =>
            reader.loadExtension(this.vectorExtension!, (error) =>
              error ? reject(error) : resolve()
            )
          );
          await this.run(`PRAGMA mmap_size=${readMmapBytes}`, [], reader);
          await this.run('BEGIN', [], reader);
        })
      );
      const heads = await settle(
        readers.map(
          async (reader) => (await this.all<Head>(headQuery, [], reader))[0]
        )
      );
      const sameSnapshot =
        head?.epoch &&
        !heads.some(
          (current) =>
            !current ||
            current.epoch !== head.epoch ||
            current.sequence !== head.sequence ||
            current.token !== head.token ||
            current.generation !== head.generation
        );
      if (!sameSnapshot && !packed) return undefined;
      const scanReaders = sameSnapshot && readers.length ? readers : [snapshot];
      const [{ id: maximum }] = await this.all<{ id: number | null }>(
        packed
          ? 'SELECT MAX(block) + 1 AS id FROM smart_vector_blocks'
          : 'SELECT MAX(id) AS id FROM smart_vectors',
        [],
        scanReaders[0]
      );
      if (maximum === null) return vectors.map(() => []);
      if (!Number.isSafeInteger(maximum) || maximum < 0) return undefined;
      signal?.throwIfAborted();
      const query = Buffer.concat(vectors);
      const rows = await settle(
        scanReaders.map(async (reader, index) => {
          const first = Math.floor((maximum * index) / scanReaders.length);
          const end = Math.floor((maximum * (index + 1)) / scanReaders.length);
          return (
            await this.all<{ hits: Buffer | null }>(
              packed
                ? 'SELECT seerr_top_blocks_v1(?, ?, ?, block, metadata, vectors, ?, ?) AS hits FROM smart_vector_blocks WHERE block >= ? AND block < ?'
                : `SELECT seerr_top_batch_ranked(?, ?, ?, vector, ${voteColumn}, id, ?) AS hits FROM smart_vectors ${scanIndex} WHERE id > ? AND id <= ?${conditions.length ? ` AND ${conditions.join(' AND ')}` : ''}`,
              packed
                ? [
                    query,
                    limit,
                    voteTable,
                    packed.genre,
                    packed.mediaType,
                    first,
                    end,
                  ]
                : [
                    query,
                    vectors[0].length,
                    limit,
                    voteTable,
                    first,
                    end,
                    ...params,
                  ],
              reader
            )
          )[0];
        })
      );
      const groups: (DenseHit & { rank: number })[][] = vectors.map(() => []);
      for (const { hits } of rows) {
        if (!hits) continue;
        let offset = 0;
        for (const group of groups) {
          if (offset + 4 > hits.length)
            throw new Error('Invalid vector results');
          const count = hits.readUInt32LE(offset);
          offset += 4;
          if (count > limit || offset + count * 24 > hits.length)
            throw new Error('Invalid vector results');
          for (let i = 0; i < count; i++) {
            const id = Number(hits.readBigInt64LE(offset));
            const score = hits.readDoubleLE(offset + 8);
            const rank = hits.readDoubleLE(offset + 16);
            offset += 24;
            if (
              !Number.isSafeInteger(id) ||
              !Number.isFinite(score) ||
              !Number.isFinite(rank)
            )
              throw new Error('Invalid vector results');
            group.push({ id, score, rank });
          }
        }
        if (offset !== hits.length) throw new Error('Invalid vector results');
      }
      signal?.throwIfAborted();
      // The partitions already computed the vote-adjusted rank. Returning it
      // avoids fetching the same rows again just to merge the shortlists.
      return groups.map((group) =>
        group
          .sort((a, b) => b.rank - a.rank || a.id - b.id)
          .slice(0, limit)
          .map(({ id, score }) => ({ id, score }))
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (packed) throw error;
      return undefined;
    } finally {
      signal?.removeEventListener('abort', interrupt);
      await Promise.all(
        readers.map(async (reader) => {
          await this.run('ROLLBACK', [], reader).catch(() => undefined);
          await this.closeConnection(reader);
        })
      );
    }
  }

  private async nativeSearch(
    snapshot: sqlite3.Database,
    vectors: readonly Buffer[],
    scanIndex: string,
    conditions: string[],
    filters: (string | number)[],
    limit: number,
    signal?: AbortSignal,
    readAhead = false,
    ranking: VectorRanking = 'neighbors'
  ): Promise<DenseHit[][] | undefined> {
    if (
      limit > 1024 ||
      vectors.length > 8 ||
      vectors.some((vector) => !vector.length || vector.length > 4096) ||
      !(await this.loadNativeReader(snapshot))
    )
      return undefined;
    if (this.nativeVoteRanking === undefined) {
      const functions = await this.all<{ name: string }>(
        "SELECT name FROM pragma_function_list WHERE name IN ('seerr_top_votes','seerr_top_batch')",
        [],
        snapshot
      ).catch(() => []);
      this.nativeVoteRanking = functions.some(
        ({ name }) => name === 'seerr_top_votes'
      );
      this.nativeBatchRanking = functions.some(
        ({ name }) => name === 'seerr_top_batch'
      );
    }
    if (readAhead && process.platform === 'darwin') {
      await (this.denseReadAhead ??= this.readAheadDensePages(snapshot));
    }
    signal?.throwIfAborted();
    const { voteColumn, voteTable } = vectorRankings[ranking];
    const interrupt = () => snapshot.interrupt();
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      const readHits = (
        data: Buffer,
        start: number,
        count: number
      ): DenseHit[] =>
        Array.from({ length: count }, (_, index) => {
          const offset = start + index * 16;
          return {
            id: Number(
              littleEndian
                ? data.readBigInt64LE(offset)
                : data.readBigInt64BE(offset)
            ),
            score: littleEndian
              ? data.readDoubleLE(offset + 8)
              : data.readDoubleBE(offset + 8),
          };
        });
      if (
        this.nativeBatchRanking &&
        vectors.length > 1 &&
        vectors.every(({ length }) => length === vectors[0].length)
      ) {
        const [{ hits }] = await this.all<{ hits: Buffer | null }>(
          `SELECT seerr_top_batch(?, ?, ?, vector, ${voteColumn}, id, ?) AS hits
           FROM smart_vectors ${scanIndex} WHERE ${conditions.join(' AND ')}`,
          [
            Buffer.concat(vectors),
            vectors[0].length,
            limit,
            voteTable,
            0,
            ...filters,
          ],
          snapshot
        );
        signal?.throwIfAborted();
        let offset = 0;
        return vectors.map(() => {
          if (!hits) return [];
          const n = littleEndian
            ? hits.readUInt32LE(offset)
            : hits.readUInt32BE(offset);
          const rows = readHits(hits, offset + 4, n);
          offset += 4 + n * 16;
          return rows;
        });
      }
      const expressions = vectors.map((_, index) =>
        this.nativeVoteRanking
          ? `seerr_top_votes(?, ?, vector, ${voteColumn}, id, ?) AS hits${index}`
          : `seerr_top(?, ?, vector, seerr_votes(?, ${voteColumn}), id) AS hits${index}`
      );
      const [row] = await this.all<Record<string, Buffer | null>>(
        `SELECT ${expressions.join(', ')} FROM smart_vectors ${scanIndex} WHERE ${conditions.join(' AND ')}`,
        [
          ...vectors.flatMap((vector) => [vector, limit, voteTable]),
          0,
          ...filters,
        ],
        snapshot
      );
      signal?.throwIfAborted();
      return vectors.map((_, index) => {
        const result = row[`hits${index}`];
        return result ? readHits(result, 0, result.length / 16) : [];
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', interrupt);
    }
  }

  vectorForNeighbor(document: SmartDocument): Buffer | undefined {
    return this.neighborVectors.get(document);
  }

  private async loadDenseDocuments(
    hits: DenseHit[][],
    snapshot: sqlite3.Database,
    withVectors = false
  ): Promise<SmartMatch[][]> {
    const documents = new Map<number, SmartDocument>();
    const ids = [
      ...new Set(hits.flatMap((group) => group.map(({ id }) => id))),
    ];
    for (let start = 0; start < ids.length; start += 500) {
      const batch = ids.slice(start, start + 500);
      const rows = await this.all<
        Pick<Row, 'id' | 'document'> & { vector?: Buffer }
      >(
        `SELECT d.id, d.document${withVectors ? ', v.vector' : ''} FROM smart_documents d${withVectors ? ' JOIN smart_vectors v ON v.id = d.id' : ''} WHERE d.id IN (${batch.map(() => '?').join(',')})`,
        batch,
        snapshot
      );
      for (const row of rows) {
        const document = JSON.parse(row.document) as SmartDocument;
        documents.set(row.id, document);
        if (row.vector) this.neighborVectors.set(document, row.vector);
      }
    }
    return hits.map((group) =>
      group.flatMap(({ id, score }) => {
        const document = documents.get(id);
        return document ? [{ document, score }] : [];
      })
    );
  }

  async search(
    vector: Buffer,
    filters: SmartFilters = {},
    limit = 30,
    signal?: AbortSignal,
    catalog = false
  ): Promise<SmartMatch[]> {
    return (
      await this.searchVectors(
        [vector],
        filters,
        limit,
        signal,
        undefined,
        catalog ? 'catalog' : 'neighbors'
      )
    )[0];
  }

  async searchMany(
    vectors: readonly Buffer[],
    filters: SmartFilters = {},
    limit = 30,
    signal?: AbortSignal
  ): Promise<SmartMatch[][]> {
    return this.searchVectors(vectors, filters, limit, signal);
  }

  async searchAudienceNeighbors(
    vector: Buffer,
    filters: SmartFilters,
    limit: number,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    return (
      await this.searchVectors(
        [vector],
        filters,
        limit,
        signal,
        undefined,
        'titleNeighbors'
      )
    )[0];
  }

  /** Reuse exact neighbors for recurring title seeds as the catalog changes. */
  async searchNeighbors(
    vectors: readonly Buffer[],
    filters: SmartFilters,
    limit: number,
    options: NeighborOptions = {}
  ): Promise<SmartMatch[][]> {
    const ranking = options.preferAudience ? 'titleNeighbors' : 'neighbors';
    if (limit > 250)
      return this.searchVectors(
        vectors,
        filters,
        limit,
        undefined,
        undefined,
        ranking
      );
    const scope = JSON.stringify([
      vectors.map((vector) => vector.toString('base64')),
      filters,
      Math.min(250, Math.max(limit, options.retain ?? limit)),
      ranking,
    ]);
    const pending = this.neighborWork.get(scope);
    if (pending) {
      if (pending.limit >= limit)
        return (await pending.promise).map((matches) =>
          matches.slice(0, limit)
        );
      // The shallow request already finds the full retained shortlist. Join
      // it before loading the extra documents through a fresh snapshot.
      await pending.promise.catch(() => []);
      return this.searchNeighbors(vectors, filters, limit, options);
    }
    const promise = this.searchVectors(
      vectors,
      filters,
      limit,
      undefined,
      options,
      ranking
    ).finally(() => this.neighborWork.delete(scope));
    this.neighborWork.set(scope, { limit, promise });
    return promise;
  }

  private async searchVectors(
    vectors: readonly Buffer[],
    filters: SmartFilters,
    limit: number,
    signal?: AbortSignal,
    neighbors?: NeighborOptions,
    ranking: VectorRanking = 'neighbors'
  ): Promise<SmartMatch[][]> {
    signal?.throwIfAborted();
    if (this.closing) throw new Error('Search index is closing');
    limit = Math.floor(limit);
    if (!(limit > 0) || !vectors.length) return vectors.map(() => []);
    // The writer continues indexing on the main connection. A separate,
    // read-only transaction keeps the vector and final document in the same
    // snapshot even when a title is updated or removed during the scan.
    return this.read(async (snapshot, transient) => {
      signal?.throwIfAborted();
      if (neighbors && !transient)
        return this.searchNeighborSnapshot(
          snapshot,
          vectors,
          filters,
          limit,
          neighbors,
          ranking
        );
      const hits = await this.scanDense(snapshot, vectors, filters, limit, {
        signal,
        transient,
        ranking,
      });
      if (transient)
        return hits.map((group) =>
          group.map(({ document, score }) => ({
            document: JSON.parse(document!) as SmartDocument,
            score,
          }))
        );
      return await this.loadDenseDocuments(hits, snapshot);
    }, true);
  }

  /** Avoid random vector lookups when a language covers much of the catalog. */
  private async languageScanIndex(
    snapshot: sqlite3.Database,
    filters: SmartFilters,
    signal?: AbortSignal
  ): Promise<string> {
    if (!filters.language) return '';
    signal?.throwIfAborted();
    const voteFloor =
      filters.minVotes !== undefined &&
      Number.isFinite(filters.minVotes) &&
      filters.minVotes > 0;
    const index = voteFloor
      ? 'smart_vector_language_votes'
      : 'smart_vector_language';
    // This bounded, covering lookup is a plan choice only. It never limits
    // candidates, and it runs in the same source snapshot as the vector scan.
    const cutoff = Math.min(
      languageIndexMaxCandidates,
      Math.max(1000, Math.floor(this.lexicalTotal / 10))
    );
    const matches = await this.all<{ over: number }>(
      `SELECT 1 AS over FROM smart_vectors INDEXED BY ${index} WHERE language = ?${voteFloor ? ' AND voteCount >= ?' : ''} LIMIT 1 OFFSET ?`,
      [filters.language, ...(voteFloor ? [filters.minVotes!] : []), cutoff],
      snapshot
    );
    signal?.throwIfAborted();
    return matches.length ? 'NOT INDEXED' : `INDEXED BY ${index}`;
  }

  private async scanDense(
    snapshot: sqlite3.Database,
    vectors: readonly Buffer[],
    filters: SmartFilters,
    limit: number,
    {
      signal,
      transient,
      ids,
      ranking = 'neighbors',
    }: {
      signal?: AbortSignal;
      transient?: boolean;
      ids?: ReadonlySet<number>;
      ranking?: VectorRanking;
    } = {}
  ): Promise<DenseHit[][]> {
    const conditions = ['id > ?'];
    const params: (string | number)[] = [];
    if (filters.mediaType) {
      conditions.push('mediaType = ?');
      params.push(filters.mediaType);
    }
    if (filters.language) {
      conditions.push('language = ?');
      params.push(filters.language);
    }
    if (filters.yearFrom !== undefined) {
      conditions.push('year >= ?');
      params.push(filters.yearFrom);
    }
    if (filters.yearTo !== undefined) {
      conditions.push('year <= ?');
      params.push(filters.yearTo);
    }
    if (filters.minRating !== undefined) {
      conditions.push('voteAverage >= ?');
      params.push(filters.minRating);
    }
    if (filters.minVotes !== undefined) {
      conditions.push('voteCount >= ?');
      params.push(filters.minVotes);
    }
    if (filters.genre !== undefined) {
      const jsonGenre =
        'EXISTS (SELECT 1 FROM json_each(genres) WHERE value = ?)';
      const reader = !transient && (await this.loadNativeReader(snapshot));
      if (reader)
        this.nativeGenreFilter ??=
          (
            await this.all(
              "SELECT 1 FROM pragma_function_list WHERE name = 'seerr_has_genre'",
              [],
              snapshot
            ).catch(() => [])
          ).length > 0;
      const useNativeGenre = reader && this.nativeGenreFilter;
      conditions.push(
        useNativeGenre
          ? `COALESCE(seerr_has_genre(genres, ?), ${jsonGenre})`
          : jsonGenre
      );
      if (useNativeGenre) params.push(filters.genre);
      params.push(filters.genre);
    }
    if (ids) {
      if (!ids.size) return vectors.map(() => []);
      conditions.push('id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...ids]));
    }
    const scanIndex = ids
      ? ''
      : await this.languageScanIndex(snapshot, filters, signal);
    if (!transient) {
      if (!ids) {
        const packed =
          this.packedVectors &&
          ranking === 'catalog' &&
          vectors.every((vector) => vector.length === packedVectorDimensions)
            ? packedVectorFilters(filters)
            : undefined;
        const parallel = await this.scanParallel(
          snapshot,
          vectors,
          scanIndex,
          conditions.slice(1),
          params,
          limit,
          signal,
          ranking,
          packed
        );
        if (parallel) return parallel;
      }
      const native = await this.nativeSearch(
        snapshot,
        vectors,
        scanIndex,
        conditions,
        params,
        limit,
        signal,
        !ids && !filters.language,
        ranking
      );
      if (native) return native;
    }
    let after = 0;
    const queries = vectors.map((vector) => ({
      score: prepareCosine(vector),
      best: [] as {
        id: number;
        score: number;
        rank: number;
        document?: string;
      }[],
    }));
    for (;;) {
      signal?.throwIfAborted();
      const rows = await this.all<
        Pick<Row, 'id' | 'vector' | 'voteCount'> & {
          voteAverage: number;
          document?: string;
        }
      >(
        `SELECT id, vector, voteCount, voteAverage${transient ? ', (SELECT document FROM smart_documents WHERE id=smart_vectors.id) AS document' : ''} FROM smart_vectors ${scanIndex} WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT 1024`,
        [after, ...params],
        snapshot
      );
      signal?.throwIfAborted();
      if (!rows.length) break;
      for (const row of rows) {
        // This bonus is independent of the query. Keep the exact order
        // when scanning several independent seeds in the same transaction.
        const votes = Math.max(0, row.voteCount);
        const bonus = vectorRankings[ranking].bonus(votes, row.voteAverage);
        const candidate = new Int8Array(
          row.vector.buffer,
          row.vector.byteOffset,
          row.vector.byteLength
        );
        for (const { score: similarity, best } of queries) {
          const score = similarity(candidate);
          const rank = score + bonus;
          if (best.length === limit && rank <= best[limit - 1].rank) continue;
          let low = 0;
          let high = best.length;
          while (low < high) {
            const middle = (low + high) >>> 1;
            if (rank > best[middle].rank) high = middle;
            else low = middle + 1;
          }
          best.splice(low, 0, {
            id: row.id,
            score,
            rank,
            document: row.document,
          });
          if (best.length > limit) best.pop();
        }
      }
      after = rows[rows.length - 1].id;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return queries.map(({ best }) => best);
  }

  private async searchNeighborSnapshot(
    snapshot: sqlite3.Database,
    vectors: readonly Buffer[],
    filters: SmartFilters,
    limit: number,
    { retain = limit, fullScan }: NeighborOptions,
    ranking: VectorRanking
  ): Promise<SmartMatch[][]> {
    const retained = Math.min(250, Math.max(limit, retain));
    const scope = [
      filters.mediaType,
      filters.language,
      filters.yearFrom,
      filters.yearTo,
      filters.genre,
      filters.minRating,
      filters.minVotes,
    ];
    if (
      scope.some(
        (value) => typeof value === 'number' && !Number.isFinite(value)
      )
    )
      return this.loadDenseDocuments(
        await this.scanDense(snapshot, vectors, filters, limit, { ranking }),
        snapshot
      );
    const [history] = await this.all<{
      oldest: number;
      latest: number;
      epoch: string | null;
      token: string | null;
    }>(
      `SELECT
        COALESCE((SELECT MIN(seq) FROM smart_neighbor_changes), 0) AS oldest,
        COALESCE((SELECT MAX(seq) FROM smart_neighbor_changes), 0) AS latest,
        (SELECT value FROM smart_state WHERE key='compactEpoch') AS epoch,
        (SELECT token FROM smart_neighbor_lineage WHERE seq=(SELECT MAX(seq) FROM smart_neighbor_changes)) AS token`,
      [],
      snapshot
    );
    const capacity = retained + neighborReserve;
    type Query = {
      vector: Buffer;
      key: string;
      diskKey: string;
      previous?: NeighborPool;
      hits?: DenseHit[];
      matches?: SmartMatch[];
      safeCount: number;
      canBeExhaustive: boolean;
    };
    const queries: Query[] = vectors.map((vector) => {
      const key = JSON.stringify([
        vector.toString('base64'),
        retained,
        scope,
        ...(ranking === 'titleNeighbors' ? [neighborAudience] : []),
      ]);
      return {
        vector,
        key,
        diskKey: diskNeighborKey(key),
        previous: this.neighbors.get(key),
        safeCount: capacity,
        canBeExhaustive: true,
      };
    });
    const missing = queries.filter(({ previous }) => !previous);
    if (missing.length) {
      const rows = await this.all<{
        key: string;
        revision: number;
        hits: string;
        exhaustive: number;
        epoch: string;
        token: string;
      }>(
        `SELECT key, revision, hits, exhaustive, epoch, token FROM smart_neighborhoods_v2
         WHERE key IN (${missing.map(() => '?').join(',')}) AND revision BETWEEN ? AND ? AND epoch = ?`,
        [
          ...missing.map(({ diskKey }) => diskKey),
          Math.max(0, history.oldest - 1),
          history.latest,
          history.epoch ?? '',
        ],
        snapshot
      ).catch(() => []);
      const byKey = new Map(rows.map((row) => [row.key, row]));
      for (const query of missing) {
        const row = byKey.get(query.diskKey);
        if (!row) continue;
        try {
          const hits: [number, number][] = JSON.parse(row.hits);
          if (
            !Array.isArray(hits) ||
            hits.length > capacity ||
            !hits.every(
              ([id, score]) =>
                Number.isSafeInteger(id) && id > 0 && Number.isFinite(score)
            )
          )
            continue;
          query.previous = {
            revision: row.revision,
            epoch: row.epoch,
            token: row.token,
            exhaustive: !!row.exhaustive,
            hits: hits.map(([id, score]) => ({ id, score })),
          };
        } catch {
          // Discard a damaged derived record and recalculate from the catalog.
        }
      }
    }
    // A restore can reuse both an inode and a sequence number. Only reuse a
    // pool if the source snapshot still contains its exact lineage token.
    const revisions = [
      ...new Set(
        queries.flatMap(({ previous }) =>
          previous && previous.revision > 0 ? [previous.revision] : []
        )
      ),
    ];
    const lineage = new Map(
      (revisions.length
        ? await this.all<{ seq: number; token: string }>(
            `SELECT seq,token FROM smart_neighbor_lineage WHERE seq IN (${revisions.map(() => '?').join(',')})`,
            revisions,
            snapshot
          )
        : []
      ).map(({ seq, token }) => [seq, token])
    );
    for (const query of queries) {
      const previous = query.previous;
      if (
        !previous ||
        !history.epoch ||
        previous.epoch !== history.epoch ||
        previous.revision > history.latest ||
        (previous.revision === 0
          ? previous.token !== '' || history.oldest > 1
          : lineage.get(previous.revision) !== previous.token)
      ) {
        query.previous = undefined;
      }
    }
    const oldestCached = Math.min(
      history.latest,
      ...queries.flatMap(({ previous }) =>
        previous && previous.revision >= history.oldest - 1
          ? [previous.revision]
          : []
      )
    );
    const changes =
      oldestCached < history.latest
        ? await this.all<{ seq: number; id: number }>(
            'SELECT seq, id FROM smart_neighbor_changes WHERE seq > ?',
            [oldestCached],
            snapshot
          )
        : [];
    const cold: Query[] = [];
    const refresh: Query[] = [];
    const refreshIds = new Set<number>();
    for (const query of queries) {
      const previous = query.previous;
      if (previous?.revision === history.latest) {
        query.hits = previous.hits;
        query.canBeExhaustive = previous.exhaustive;
        continue;
      }
      if (
        previous &&
        previous.revision >= history.oldest - 1 &&
        previous.revision < history.latest
      ) {
        const changed = new Set(
          changes
            .filter(({ seq }) => seq > previous.revision)
            .map(({ id }) => id)
        );
        const untouched = previous.hits.filter(
          ({ id }) => !changed.has(id)
        ).length;
        // Unchanged cached hits still outrank every unchanged row outside the
        // pool. If the reserve cannot cover removals, run the exact full scan.
        const safeCount = previous.exhaustive ? capacity : untouched;
        if (safeCount >= retained && changed.size <= maxNeighborDelta) {
          query.safeCount = safeCount;
          query.canBeExhaustive = previous.exhaustive;
          refresh.push(query);
          for (const { id } of previous.hits) refreshIds.add(id);
          for (const id of changed) refreshIds.add(id);
          continue;
        }
      }
      cold.push(query);
    }
    if (cold.length) {
      const scan = () =>
        this.scanDense(
          snapshot,
          cold.map(({ vector }) => vector),
          filters,
          capacity,
          { ranking }
        );
      const groups = await (fullScan ? fullScan(scan) : scan());
      cold.forEach((query, index) => {
        query.hits = groups[index];
      });
    }
    if (refresh.length) {
      const groups = await this.scanDense(
        snapshot,
        refresh.map(({ vector }) => vector),
        filters,
        capacity,
        { ids: refreshIds, ranking }
      );
      refresh.forEach((query, index) => {
        query.hits = groups[index].slice(0, query.safeCount);
      });
    }
    const loaded = await this.loadDenseDocuments(
      queries.map(({ hits }) => hits!.slice(0, limit)),
      snapshot,
      true
    );
    queries.forEach((query, i) => {
      query.matches = loaded[i];
    });
    for (const { key, hits, canBeExhaustive } of queries) {
      if (!hits || (this.neighbors.peek(key)?.revision ?? -1) > history.latest)
        continue;
      this.neighbors.set(key, {
        revision: history.latest,
        hits,
        epoch: history.epoch ?? '',
        token: history.token ?? '',
        exhaustive: canBeExhaustive && hits.length < capacity,
      });
    }
    const save = [
      ...new Map(
        [...cold, ...refresh].map((query) => [query.diskKey, query])
      ).values(),
    ];
    if (save.length) {
      const used = Date.now();
      this.neighborWrite = this.neighborWrite
        .then(() =>
          this.run(
            `INSERT INTO smart_neighborhoods_v2(key, revision, hits, exhaustive, used, epoch, token)
         VALUES ${save.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
         ON CONFLICT(key) DO UPDATE SET revision = excluded.revision, hits = excluded.hits,
           exhaustive = excluded.exhaustive, used = excluded.used, epoch=excluded.epoch, token=excluded.token
         WHERE excluded.epoch != smart_neighborhoods_v2.epoch OR excluded.revision >= smart_neighborhoods_v2.revision`,
            save.flatMap(({ diskKey, hits, canBeExhaustive }) => [
              diskKey,
              history.latest,
              JSON.stringify(hits!.map(({ id, score }) => [id, score])),
              Number(canBeExhaustive && hits!.length < capacity),
              used,
              history.epoch ?? '',
              history.token ?? '',
            ])
          )
        )
        .then(() =>
          this.run(`DELETE FROM smart_neighborhoods_v2 WHERE key IN (
          SELECT key FROM smart_neighborhoods_v2 ORDER BY used DESC, key LIMIT -1 OFFSET ${diskNeighborhoods}
        )`)
        )
        .catch(() => undefined);
    }
    return queries.map(({ matches }) => matches!.slice(0, limit));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.pauseLexical();
    await this.lexicalTask;
    await this.metadataIndexTask;
    await Promise.all(this.activeSearches);
    await this.neighborWrite;
    const idle = this.idleDenseReader;
    this.idleDenseReader = undefined;
    await Promise.all([
      this.closeConnection(this.db),
      idle && this.closeConnection(idle),
      ...this.idleSearchReaders
        .splice(0)
        .map((reader) => this.closeConnection(reader)),
    ]);
  }
}
