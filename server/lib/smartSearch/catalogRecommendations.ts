import { setTimeout as delay } from 'node:timers/promises';
import type { SmartStore } from './store';
import type { MetadataSource, SmartDocument, SmartMediaType } from './types';
import { smartMediaTypes } from './types';

const day = 24 * 60 * 60 * 1000;
const refreshAge = 28 * day;
const maxAge = 84 * day;
const batchPerMediaType = 16;
const requestSpacing = 200;
const maxLinks = 20;

const catalogPrefix = (source: string) => `catalogRecommendations:${source}:`;
const typePrefix = (source: string, mediaType: SmartMediaType) =>
  `${catalogPrefix(source)}${mediaType}:`;

/** A miss stays local. Only the scheduled public-catalog worker fills the cache. */
export async function readCatalogRecommendations(
  store: SmartStore,
  source: string,
  mediaType: SmartMediaType,
  id: string
): Promise<SmartDocument[]> {
  const raw = await store.getState(`${typePrefix(source, mediaType)}${id}`);
  if (!raw) return [];
  let cached: unknown;
  try {
    cached = JSON.parse(raw);
  } catch {
    return [];
  }
  if (
    !cached ||
    typeof cached !== 'object' ||
    !('refreshedAt' in cached) ||
    typeof cached.refreshedAt !== 'number' ||
    cached.refreshedAt <= Date.now() - maxAge ||
    !('ids' in cached) ||
    !Array.isArray(cached.ids)
  )
    return [];
  const ids = cached.ids
    .filter((related): related is string => typeof related === 'string')
    .slice(0, maxLinks);
  const documents = await store.findDocuments(source, mediaType, ids);
  const byId = new Map(
    documents.map((document) => [document.sourceId, document])
  );
  return ids.flatMap((related) => {
    const document = byId.get(related);
    return document ? [document] : [];
  });
}

/** Select work exclusively from the public catalog's own audience counts. */
export async function refreshCatalogRecommendations(
  store: SmartStore,
  source: MetadataSource,
  signal: AbortSignal
): Promise<void> {
  if (!source.fetchRecommendations) return;
  signal.throwIfAborted();
  const now = Date.now();
  const groups = await Promise.all(
    smartMediaTypes.map((mediaType) =>
      store.catalogRecommendationSeeds(
        source.id,
        mediaType,
        typePrefix(source.id, mediaType),
        now - refreshAge,
        batchPerMediaType
      )
    )
  );
  const titles = groups
    .flatMap((ids, group) =>
      ids.map((id, rank) => ({ id, rank, mediaType: smartMediaTypes[group] }))
    )
    .sort((a, b) => a.rank - b.rank);

  for (const [index, { id, mediaType }] of titles.entries()) {
    if (index) await delay(requestSpacing, undefined, { signal });
    signal.throwIfAborted();
    const ids = await source.fetchRecommendations(mediaType, id, signal);
    signal.throwIfAborted();
    await store.setState(
      `${typePrefix(source.id, mediaType)}${id}`,
      JSON.stringify({
        refreshedAt: Date.now(),
        ids: [...new Set(ids.filter((related) => related !== id))].slice(
          0,
          maxLinks
        ),
      })
    );
  }
  signal.throwIfAborted();
  await store.pruneCatalogRecommendations(
    catalogPrefix(source.id),
    now - maxAge
  );
}
