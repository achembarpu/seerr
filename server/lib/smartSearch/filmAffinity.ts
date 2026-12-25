import sqlite3 from 'sqlite3';
import type { SmartMatch, SmartStore } from './store';
import type { SmartDocument } from './types';

export const filmAffinityFilename = 'smart-film-affinity.sqlite3';
const recordBytes = 8;
const maxNeighbors = 220;
const article = 'the|an?|le|la|les|el|los|las|il|lo|i|gli';
const trailingArticle = new RegExp(`, (?:${article})$`, 'iu');
const leadingArticle = new RegExp(`^(?:${article})\\s+`, 'iu');

function filmTitle(title: string): string {
  return title
    .trim()
    .replace(trailingArticle, '')
    .replace(leadingArticle, '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** A public ratings row can carry an old title or an alternate translation. */
function sameFilm(title: string, document: SmartDocument): boolean {
  const year = title.match(/\((\d{4})\)\s*$/u)?.[1];
  if (year && document.year && Math.abs(document.year - Number(year)) > 1)
    return false;
  const catalogTitles = new Set(
    [document.title, document.card.originalTitle]
      .filter((name): name is string => !!name)
      .map(filmTitle)
  );
  return [
    title.replace(/\([^()]*\)/gu, ''),
    ...Array.from(title.matchAll(/\(([^()]*)\)/gu), (match) => match[1]).filter(
      (name) => !/^\d{4}$/u.test(name)
    ),
  ].some((name) => catalogTitles.has(filmTitle(name)));
}

export async function readFilmAffinity(
  filename: string,
  store: Pick<SmartStore, 'findDocuments'>,
  seed: SmartDocument,
  signal?: AbortSignal,
  limit = maxNeighbors
): Promise<SmartMatch[]> {
  if (seed.source !== 'tmdb' || seed.mediaType !== 'movie') return [];
  const id = Number(seed.sourceId);
  if (!Number.isSafeInteger(id) || id < 1) return [];
  signal?.throwIfAborted();
  const db = await new Promise<sqlite3.Database>((resolve, reject) => {
    const connection: sqlite3.Database = new sqlite3.Database(
      filename,
      sqlite3.OPEN_READONLY,
      (error) => (error ? reject(error) : resolve(connection))
    );
  });
  const all = <T>(query: string, params: number[] = []) =>
    new Promise<T[]>((resolve, reject) =>
      db.all<T>(query, params, (error, rows) =>
        error ? reject(error) : resolve(rows)
      )
    );
  try {
    const [schema] = await all<{ user_version: number }>('PRAGMA user_version');
    if (schema?.user_version !== 1) return [];
    const [row] = await all<{ title: string; neighbors: Buffer }>(
      `SELECT t.title, a.neighbors FROM film_affinities a
       JOIN film_titles t ON t.id = a.id WHERE a.id = ?`,
      [id]
    );
    if (!row || !sameFilm(row.title, seed) || !Buffer.isBuffer(row.neighbors))
      return [];
    const { neighbors } = row;
    const count = neighbors.length / recordBytes;
    if (!Number.isInteger(count) || count < 1 || count > maxNeighbors)
      return [];
    const best = neighbors.readFloatLE(4);
    if (!Number.isFinite(best) || best <= 0) return [];
    const candidates = new Map<number, number>();
    for (let rank = 0; rank < Math.min(count, limit); rank++) {
      const offset = rank * recordBytes;
      const target = neighbors.readUInt32LE(offset);
      const affinity = neighbors.readFloatLE(offset + 4);
      if (
        target &&
        target !== id &&
        !candidates.has(target) &&
        Number.isFinite(affinity) &&
        affinity > 0 &&
        affinity <= best
      ) {
        candidates.set(
          target,
          (0.62 * 24) / (24 + rank) + (0.38 * affinity) / best
        );
      }
    }
    if (!candidates.size) return [];
    const ids = [...candidates.keys()];
    signal?.throwIfAborted();
    const [titles, documents] = await Promise.all([
      all<{ id: number; title: string }>(
        `SELECT id, title FROM film_titles WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids
      ),
      store.findDocuments('tmdb', 'movie', ids.map(String), signal),
    ]);
    signal?.throwIfAborted();
    const names = new Map(titles.map(({ id, title }) => [id, title]));
    return documents.flatMap((document) => {
      const id = Number(document.sourceId);
      const name = names.get(id);
      const score = candidates.get(id);
      return name && score && sameFilm(name, document)
        ? [{ document, score }]
        : [];
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      db.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
