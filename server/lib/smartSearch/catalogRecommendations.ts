import { setTimeout as delay } from 'node:timers/promises';
import type { SmartMatch, SmartStore } from './store';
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

function catalogMatches(
  ranked: ReturnType<typeof rankedCatalogTargets>,
  byId: ReadonlyMap<string, SmartDocument>
): CatalogRecommendation[] {
  return ranked
    .flatMap(({ target, strength, direct, reverse }) => {
      const document = byId.get(target);
      return document ? [{ document, strength, direct, reverse }] : [];
    })
    .slice(0, 36);
}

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
  return ranked.map((list) => catalogMatches(list, byId));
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

function rankedSeriesTargets(
  { incoming, outgoing }: Graph,
  id: string,
  limit = 60
) {
  const coListed = new Map<string, number[]>();
  const sharedTargets = new Map<string, number[]>();
  const record = (
    evidence: Map<string, number[]>,
    target: string,
    value: number
  ) => {
    if (target === id) return;
    const weights = evidence.get(target);
    if (weights) weights.push(value);
    else evidence.set(target, [value]);
  };
  const lists = incoming.get(id) ?? [];
  for (const { id: origin, rank } of lists)
    for (const target of outgoing.get(origin) ?? [])
      record(coListed, target.id, linkWeight(rank) * linkWeight(target.rank));

  for (const target of outgoing.get(id) ?? []) {
    const origins = incoming.get(target.id) ?? [];
    const weight = linkWeight(target.rank) / Math.sqrt(1 + origins.length / 12);
    for (const origin of origins)
      record(sharedTargets, origin.id, weight * linkWeight(origin.rank));
  }

  // Two independent lists corroborate an indirect connection. A popular
  // series appearing on many lists provides less evidence for any one pair.
  const combined = (weights: number[] = []): number =>
    weights.length < 2
      ? 0
      : weights
          .sort((a, b) => b - a)
          .slice(0, 6)
          .reduce((sum, score) => sum + score, 0);
  return [...new Set([...coListed.keys(), ...sharedTargets.keys()])]
    .map((target) => {
      const overlap =
        combined(coListed.get(target)) /
        Math.sqrt(
          (2 + Math.min(lists.length, 15)) *
            (2 + Math.min(incoming.get(target)?.length ?? 0, 15))
        );
      const shared = combined(sharedTargets.get(target)) / 5;
      return {
        id: target,
        weight: Math.max(overlap, shared) + 0.25 * Math.min(overlap, shared),
      };
    })
    .filter(({ weight }) => weight > 0)
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .slice(0, limit);
}

function seriesMatches(
  ranked: ReturnType<typeof rankedSeriesTargets>,
  byId: ReadonlyMap<string, SmartDocument>
): SmartMatch[] {
  return ranked.flatMap(({ id, weight }, rank) => {
    const document = byId.get(id);
    return document
      ? [
          {
            document,
            score:
              (0.65 * 18) / (18 + rank) + (0.35 * weight) / ranked[0].weight,
          },
        ]
      : [];
  });
}

/** Recover series with several public recommendations in common. */
export async function readSeriesAffinity(
  store: SmartStore,
  source: string,
  id: string,
  limit?: number,
  signal?: AbortSignal
): Promise<SmartMatch[]> {
  const graph = await readGraph(store, typePrefix(source, 'tv'));
  const ranked = rankedSeriesTargets(graph, id, limit);
  if (!ranked.length) return [];
  const documents = await store.findDocuments(
    source,
    'tv',
    ranked.map((row) => row.id),
    signal
  );
  return seriesMatches(
    ranked,
    new Map(documents.map((doc) => [doc.sourceId, doc]))
  );
}

/** More Like This needs both kinds of evidence from the same public TV graph. */
export async function readSeriesRecommendations(
  store: SmartStore,
  source: string,
  id: string
): Promise<{ catalog: CatalogRecommendation[]; affinity: SmartMatch[] }> {
  const graph = await readGraph(store, typePrefix(source, 'tv'));
  const catalog = rankedCatalogTargets(graph, id);
  const affinity = rankedSeriesTargets(graph, id);
  const ids = [
    ...new Set([
      ...catalog.map(({ target }) => target),
      ...affinity.map(({ id }) => id),
    ]),
  ];
  const docs = ids.length ? await store.findDocuments(source, 'tv', ids) : [];
  const byId = new Map(docs.map((doc) => [doc.sourceId, doc]));
  return {
    catalog: catalogMatches(catalog, byId),
    affinity: seriesMatches(affinity, byId),
  };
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
