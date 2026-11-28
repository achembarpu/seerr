import { MediaStatus } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { setTimeout as delay } from 'node:timers/promises';
import type { SmartStore } from './store';
import type { MetadataSource, SmartDocument, SmartMediaType } from './types';

type LibraryRow = { rowId: number; type: string; id: number };
export type ReconciliationTitle = { type: SmartMediaType; id: string };
type Title = ReconciliationTitle;
type Checkpoint = { after: number; finished: boolean; retry: Title[] };

const stateKey = 'libraryReconciliation';
const pageSize = 40;
const maxRetries = 200;
const concurrency = 4;
const waveInterval = 250;

async function loadLibraryPage(
  after: number,
  limit: number
): Promise<LibraryRow[]> {
  const rows = await getRepository(Media)
    .createQueryBuilder('media')
    .select('media.id', 'rowId')
    .addSelect('media.mediaType', 'type')
    .addSelect('media.tmdbId', 'id')
    .where('media.id > :after', { after })
    .andWhere(
      '(media.status IN (:...available) OR media.status4k IN (:...available))',
      {
        available: [MediaStatus.AVAILABLE, MediaStatus.PARTIALLY_AVAILABLE],
      }
    )
    .orderBy('media.id', 'ASC')
    .limit(limit)
    .getRawMany<LibraryRow>();
  return rows.map((row) => ({
    ...row,
    rowId: Number(row.rowId),
    id: Number(row.id),
  }));
}

const key = ({ type, id }: Title) => `${type}:${id}`;

function title(type: string, id: string | number): Title | undefined {
  const numeric = Number(id);
  if (
    (type !== 'movie' && type !== 'tv') ||
    !Number.isSafeInteger(numeric) ||
    numeric <= 0
  )
    return undefined;
  return { type, id: String(numeric) };
}

type ReconciliationOptions = {
  store: Pick<SmartStore, 'existing'>;
  source: Pick<MetadataSource, 'id' | 'fetchOne'>;
  indexDocuments: (
    type: SmartMediaType,
    documents: SmartDocument[]
  ) => Promise<void>;
  signal: AbortSignal;
  interval?: number;
};

/** Reconcile a bounded set of already-authorized TMDB identities. */
export async function reconcileTitles({
  store,
  source,
  indexDocuments,
  signal,
  interval = waveInterval,
  titles,
}: ReconciliationOptions & { titles: ReconciliationTitle[] }): Promise<{
  indexed: number;
  retry: ReconciliationTitle[];
}> {
  if (titles.length > pageSize * 2)
    throw new Error('Too many titles for one reconciliation pass');
  if (source.id !== 'tmdb') return { indexed: 0, retry: [] };
  signal.throwIfAborted();
  const candidates = new Map<string, Title>();
  for (const candidate of titles) {
    const item = title(candidate.type, candidate.id);
    if (item) candidates.set(key(item), item);
  }
  const missing: Title[] = [];
  for (const type of ['movie', 'tv'] as const) {
    const items = [...candidates.values()].filter((item) => item.type === type);
    if (!items.length) continue;
    const existing = await store.existing(
      source.id,
      type,
      items.map(({ id }) => id)
    );
    missing.push(...items.filter(({ id }) => !existing.has(id)));
  }
  const failed: Title[] = [];
  const documents: Record<SmartMediaType, SmartDocument[]> = {
    movie: [],
    tv: [],
  };
  for (let offset = 0; offset < missing.length; offset += concurrency) {
    signal.throwIfAborted();
    const started = Date.now();
    const wave = missing.slice(offset, offset + concurrency);
    const results = await Promise.allSettled(
      wave.map(({ type, id }) => source.fetchOne(type, id, signal))
    );
    signal.throwIfAborted();
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        if (result.reason?.response?.status !== 404) failed.push(wave[index]);
      } else if (result.value?.overview.trim())
        documents[wave[index].type].push(result.value);
    }
    const wait = interval - (Date.now() - started);
    if (wait > 0 && offset + wave.length < missing.length)
      await delay(wait, undefined, { signal });
  }
  for (const type of ['movie', 'tv'] as const) {
    signal.throwIfAborted();
    if (documents[type].length) await indexDocuments(type, documents[type]);
  }
  signal.throwIfAborted();
  return {
    indexed: documents.movie.length + documents.tv.length,
    retry: failed,
  };
}

/** Process one bounded page; callers can continue until complete. */
export async function reconcileLibrary({
  store,
  source,
  indexDocuments,
  signal,
  loadPage = loadLibraryPage,
  interval = waveInterval,
}: ReconciliationOptions & {
  store: Pick<SmartStore, 'existing' | 'getState' | 'setState'>;
  loadPage?: (after: number, limit: number) => Promise<LibraryRow[]>;
}): Promise<{
  scanned: number;
  indexed: number;
  retryable: number;
  complete: boolean;
}> {
  if (source.id !== 'tmdb')
    return { scanned: 0, indexed: 0, retryable: 0, complete: true };
  signal.throwIfAborted();
  const saved = await store.getState(stateKey);
  const state: Checkpoint = saved
    ? JSON.parse(saved)
    : { after: 0, finished: false, retry: [] };
  const retry = state.retry.slice(0, pageSize);
  const remaining = state.retry.slice(retry.length);
  // Reserve room for every previously failed title if this wave fails again.
  const limit = Math.min(
    pageSize,
    Math.max(0, maxRetries - state.retry.length)
  );
  const rows =
    !state.finished && limit ? await loadPage(state.after, limit) : [];
  signal.throwIfAborted();
  const titles = [...retry];
  for (const row of rows) {
    const item = title(row.type, row.id);
    if (item) titles.push(item);
  }
  const result = await reconcileTitles({
    store,
    source,
    indexDocuments,
    signal,
    interval,
    titles,
  });
  const pending = new Map<string, Title>();
  for (const item of [...remaining, ...result.retry])
    pending.set(key(item), item);
  const finished = state.finished || (limit > 0 && rows.length < limit);
  const complete = finished && pending.size === 0;
  const next: Checkpoint = {
    after: rows.length ? rows[rows.length - 1].rowId : state.after,
    finished,
    retry: [...pending.values()],
  };
  await store.setState(stateKey, complete ? '' : JSON.stringify(next));
  return {
    scanned: rows.length,
    indexed: result.indexed,
    retryable: pending.size,
    complete,
  };
}
