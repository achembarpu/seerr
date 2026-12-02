import { normalizeTitle } from '@server/lib/searchIndex/ranking';
import type { SmartStore } from './store';
import type { SmartDocument } from './types';

export const shortFilmWeight = 0.9;

function isShortFilm(document: SmartDocument): boolean {
  if (document.mediaType !== 'movie') return false;
  if (typeof document.runtime === 'number' && document.runtime > 0)
    return document.runtime <= 40;
  return (
    document.keywords?.some((keyword) => /^short films?$/iu.test(keyword)) ||
    /^(?:in )?(?:(?:this is )?(?:a|an)|this|the) (?:award-winning |animated |stop[- ]motion |documentary )*short (?:film\b|documentary\b)|^(?:an?|this) (?:animated|stop[- ]motion) short\b/iu.test(
      document.overview.trim()
    )
  );
}

export async function shortFilmsForSearch(
  query: string,
  documents: SmartDocument[],
  store?: SmartStore,
  signal?: AbortSignal
): Promise<Set<SmartDocument>> {
  const shorts = new Set<SmartDocument>();
  if (
    /\b(?:shorts?|cortometrajes?|kurzfilme?|courts?[- ]métrages?|curtas?[- ]metragens?)\b|短編|ショートフィルム/iu.test(
      query
    )
  )
    return shorts;
  const title = normalizeTitle(query);
  const films = documents.filter(
    (document) =>
      document.mediaType === 'movie' && normalizeTitle(document.title) !== title
  );
  if (!films.length) return shorts;
  // Enrichment keeps tags in a side table independently of the vectors.
  await store?.hydrateKeywords?.(films, signal).catch(() => undefined);
  signal?.throwIfAborted();
  for (const film of films) if (isShortFilm(film)) shorts.add(film);
  return shorts;
}
