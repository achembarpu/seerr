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

type Link = { id: string; rank: number };
type Graph = {
  outgoing: Map<string, Link[]>;
  incoming: Map<string, Link[]>;
};

export interface CatalogRecommendation {
  document: SmartDocument;
  strength: number;
  direct: boolean;
  reverse?: boolean;
}

const graphs = new WeakMap<
  SmartStore,
  Map<string, { expires: number; value: Promise<Graph> }>
>();
const graphLifetime = 5 * 60 * 1000;
const linkWeight = (rank: number) => 1 / Math.sqrt(1 + rank / 4);

function readGraph(store: SmartStore, prefix: string): Promise<Graph> {
  let entries = graphs.get(store);
  if (!entries) graphs.set(store, (entries = new Map()));
  const now = Date.now();
  const cached = entries.get(prefix);
  if (cached && cached.expires > now) return cached.value;

  const value = store
    .catalogRecommendationLists(prefix, now - maxAge)
    .then((rows) => {
      const outgoing = new Map<string, Link[]>();
      const incoming = new Map<string, Link[]>();
      for (const { key, value } of rows) {
        const id = key.slice(prefix.length);
        const ids: unknown = JSON.parse(value).ids;
        if (!Array.isArray(ids)) continue;
        const links = [...new Set(ids)]
          .filter(
            (target): target is string =>
              typeof target === 'string' && target !== id
          )
          .slice(0, maxLinks)
          .map((target, rank) => ({ id: target, rank }));
        outgoing.set(id, links);
        for (const link of links) {
          const reverse = incoming.get(link.id);
          if (reverse) reverse.push({ id, rank: link.rank });
          else incoming.set(link.id, [{ id, rank: link.rank }]);
        }
      }
      return { outgoing, incoming };
    })
    .catch((error) => {
      if (entries.get(prefix)?.value === value) entries.delete(prefix);
      throw error;
    });
  entries.set(prefix, { expires: now + graphLifetime, value });
  return value;
}

const rankedCatalogTargets = (graph: Graph, id: string) => {
  const paths = new Map<
    string,
    { direct: number; reverse: number; paths: number[] }
  >();
  const path = (target: string) => {
    const existing = paths.get(target);
    if (existing) return existing;
    const added = { direct: 0, reverse: 0, paths: [] as number[] };
    paths.set(target, added);
    return added;
  };

  for (const { id: target, rank } of graph.outgoing.get(id) ?? [])
    path(target).direct = linkWeight(rank);
  for (const { id: target, rank } of graph.incoming.get(id) ?? [])
    path(target).reverse = linkWeight(rank);

  // A common intermediate (such as a blockbuster in many lists) is a weak
  // witness. Two different intermediates can recover a missing direct edge.
  const bridges = [...paths]
    .map(([id, { direct, reverse }]) => ({
      id,
      weight:
        Math.max(direct, 0.75 * reverse) /
        Math.sqrt(1 + (graph.incoming.get(id)?.length ?? 0) / 12),
    }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12);
  for (const bridge of bridges) {
    for (const { id: target, rank } of graph.outgoing.get(bridge.id) ?? []) {
      if (target !== id)
        path(target).paths.push(bridge.weight * linkWeight(rank));
    }
  }
  return (
    [...paths]
      .flatMap(([target, { direct, reverse, paths }]) => {
        if (!direct && !reverse && paths.length < 2) return [];
        paths.sort((a, b) => b - a);
        const indirect = paths.length > 1 ? 0.27 * (paths[0] + paths[1]) : 0;
        const strength =
          direct * 0.68 + reverse * (direct ? 0.24 : 0.48) + indirect;
        return [
          {
            target,
            strength: Math.min(1, strength),
            direct: !!direct,
            reverse: !!reverse,
          },
        ];
      })
      .sort(
        (a, b) => b.strength - a.strength || Number(b.direct) - Number(a.direct)
      )
      // Some linked titles have no local document. Reserve additional ranked
      // links so missing rows do not leave the candidate pool artificially small.
      .slice(0, 72)
  );
};

/** Private activity never populates the graph. Expand only locally cached public links. */
export async function readCatalogRecommendationsForTitles(
  store: SmartStore,
  source: string,
  mediaType: SmartMediaType,
  ids: readonly string[]
): Promise<CatalogRecommendation[][]> {
  if (!ids.length) return [];
  const graph = await readGraph(store, typePrefix(source, mediaType));
  const ranked = ids.map((id) => rankedCatalogTargets(graph, id));
  const targets = [
    ...new Set(ranked.flatMap((list) => list.map(({ target }) => target))),
  ];
  const docs = targets.length
    ? await store.findDocuments(source, mediaType, targets)
    : [];
  const byId = new Map(docs.map((doc) => [doc.sourceId, doc]));
  return ranked.map((list) =>
    list
      .flatMap(({ target, strength, direct, reverse }) => {
        const document = byId.get(target);
        return document ? [{ document, strength, direct, reverse }] : [];
      })
      .slice(0, 36)
  );
}

export async function readCatalogRecommendations(
  store: SmartStore,
  source: string,
  mediaType: SmartMediaType,
  id: string
): Promise<CatalogRecommendation[]> {
  return (
    await readCatalogRecommendationsForTitles(store, source, mediaType, [id])
  )[0];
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
  graphs.delete(store);
}
