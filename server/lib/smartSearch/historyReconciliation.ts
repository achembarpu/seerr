import type { WatchedTitle } from '@server/entity/PlexWatchHistory';
import {
  reconcileTitles,
  type ReconciliationTitle,
} from './libraryReconciliation';
import type { SmartStore } from './store';
import type { MetadataSource, SmartDocument, SmartMediaType } from './types';

type HistorySource = {
  indexingUsers(): Promise<number[]>;
  indexableTitles(userId: number): Promise<WatchedTitle[]>;
  onIndexingRevoked(listener: (userId: number) => void): () => void;
};
type Options = {
  store: Pick<SmartStore, 'existing'>;
  source: Pick<MetadataSource, 'id' | 'fetchOne'>;
  indexDocuments: (
    type: SmartMediaType,
    documents: SmartDocument[],
    signal: AbortSignal
  ) => Promise<void>;
  signal: AbortSignal;
  interval?: number;
};

const retryDelay = 60 * 60 * 1000;
const missingDelay = 24 * retryDelay;
const batchSize = 40;
const key = (userId: number, title: ReconciliationTitle) =>
  `${userId}:${title.type}:${title.id}`;

/** Only opted-in histories select remote lookups; retry state stays in memory. */
export class HistoryReconciliation {
  private readonly active = new Map<number, AbortController>();
  private readonly retryAfter = new Map<string, number>();
  private readonly unsubscribe: () => void;
  private afterUser = 0;

  constructor(private readonly history: HistorySource) {
    this.unsubscribe = history.onIndexingRevoked((userId) => {
      this.active.get(userId)?.abort();
      for (const entry of this.retryAfter.keys())
        if (entry.startsWith(`${userId}:`)) this.retryAfter.delete(entry);
    });
  }

  close() {
    this.unsubscribe();
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
    this.retryAfter.clear();
  }

  async run({
    store,
    source,
    indexDocuments,
    signal,
    interval,
  }: Options): Promise<number | undefined> {
    if (source.id !== 'tmdb') return undefined;
    signal.throwIfAborted();
    const now = Date.now();
    for (const [entry, until] of this.retryAfter)
      if (until <= now) this.retryAfter.delete(entry);
    const users = (await this.history.indexingUsers()).sort((a, b) => a - b);
    signal.throwIfAborted();
    const remaining = users.filter((user) => user > this.afterUser);
    const batch = remaining.slice(0, 10);
    this.afterUser =
      batch.length === 10 && remaining.length > 10
        ? batch[batch.length - 1]
        : 0;
    let next: number | undefined = this.afterUser ? 30_000 : undefined;

    for (const userId of batch) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const combined = controller.signal;
      this.active.set(userId, controller);
      try {
        const titles = await this.history.indexableTitles(userId);
        combined.throwIfAborted();
        const unique = new Map<string, ReconciliationTitle>();
        for (const { type, id } of titles)
          if (
            (type === 'movie' || type === 'tv') &&
            /^\d+$/.test(id) &&
            Number(id) > 0 &&
            Number.isSafeInteger(Number(id))
          )
            unique.set(`${type}:${id}`, { type, id });
        const missing: ReconciliationTitle[] = [];
        for (const type of ['movie', 'tv'] as const) {
          const items = [...unique.values()].filter(
            (item) => item.type === type
          );
          for (let offset = 0; offset < items.length; offset += 200) {
            combined.throwIfAborted();
            const chunk = items.slice(offset, offset + 200);
            const existing = await store.existing(
              source.id,
              type,
              chunk.map(({ id }) => id)
            );
            missing.push(
              ...chunk.filter(
                (item) =>
                  !existing.has(item.id) &&
                  !this.retryAfter.has(key(userId, item))
              )
            );
          }
        }
        if (missing.length > batchSize) next = 30_000;
        // A reconciliation wave checks several titles concurrently. Share only
        // the in-flight consent read; the next wave checks the history again.
        let pendingHistory: Promise<Set<string>> | undefined;
        const currentHistory = () => {
          if (pendingHistory) return pendingHistory;
          const pending = this.history
            .indexableTitles(userId)
            .then(
              (current) =>
                new Set(current.map(({ type, id }) => `${type}:${id}`))
            );
          pendingHistory = pending;
          const clear = () => {
            if (pendingHistory === pending) pendingHistory = undefined;
          };
          void pending.then(clear, clear);
          return pending;
        };
        const guardedSource = {
          id: source.id,
          fetchOne: async (
            type: SmartMediaType,
            id: string,
            requestSignal?: AbortSignal
          ) => {
            const title = { type, id };
            const current = await currentHistory();
            combined.throwIfAborted();
            if (!current.has(`${type}:${id}`)) return undefined;
            try {
              const document = await source.fetchOne(type, id, requestSignal);
              combined.throwIfAborted();
              if (!document?.overview.trim())
                this.retryAfter.set(
                  key(userId, title),
                  Date.now() + missingDelay
                );
              return document;
            } catch (error) {
              if (!combined.aborted)
                this.retryAfter.set(
                  key(userId, title),
                  Date.now() +
                    ((error as { response?: { status?: number } })?.response
                      ?.status === 404
                      ? missingDelay
                      : retryDelay)
                );
              throw error;
            }
          },
        };
        const result = await reconcileTitles({
          store,
          source: guardedSource,
          signal: combined,
          interval,
          titles: missing.slice(0, batchSize),
          indexDocuments: (type, documents) =>
            indexDocuments(type, documents, combined),
        });
        if (result.retry.length) next = Math.min(next ?? Infinity, retryDelay);
      } catch (error) {
        signal.throwIfAborted();
        if (!controller.signal.aborted) throw error;
      } finally {
        signal.removeEventListener('abort', abort);
        if (this.active.get(userId) === controller) this.active.delete(userId);
      }
    }
    for (const until of this.retryAfter.values())
      next = Math.min(next ?? Infinity, Math.max(60_000, until - Date.now()));
    while (this.retryAfter.size > 4096)
      this.retryAfter.delete(this.retryAfter.keys().next().value!);
    return next;
  }
}
