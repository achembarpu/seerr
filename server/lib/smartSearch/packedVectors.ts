import type { SmartFilters } from './types';

export const packedVectorDimensions = 256;
const packedVectorRows = 96;
const metadataBytes = 37;
const genres = [
  12, 14, 16, 18, 27, 28, 35, 36, 37, 53, 80, 99, 878, 9648, 10402, 10749,
  10751, 10752, 10759, 10762, 10763, 10764, 10765, 10766, 10767, 10768, 10770,
];
const genreValues = genres
  .map((id, index) => `WHEN ${id} THEN ${2 ** index}`)
  .join(' ');
const block = (row: string) => `((${row}.id - 1) / ${packedVectorRows})`;
const slot = (row: string) => `((${row}.id - 1) % ${packedVectorRows})`;
const votes = (row: string) => `max(0, min(1000, ${row}.voteCount))`;
const metadata = (row: string) => `CAST(
  unhex(printf('%08X', (SELECT coalesce(sum(DISTINCT CASE value ${genreValues} ELSE 0 END), 0)
    FROM json_each(${row}.genres)))) ||
  CASE ${row}.mediaType WHEN 'movie' THEN 'M' WHEN 'tv' THEN 'T' ELSE '?' END ||
  CASE WHEN ${votes(row)} = CAST(${votes(row)} AS INTEGER)
    THEN printf('%04d', ${votes(row)}) || zeroblob(28)
    ELSE printf('%!32.26g', ${votes(row)}) END AS BLOB)`;
const vector = (
  row: string
) => `CASE WHEN length(${row}.vector) = ${packedVectorDimensions}
  THEN ${row}.vector ELSE zeroblob(${packedVectorDimensions}) END`;

export function packedVectorFilters(filters: SmartFilters) {
  const genreIndex =
    filters.genre === undefined ? -1 : genres.indexOf(filters.genre);
  if (
    filters.language ||
    filters.yearFrom !== undefined ||
    filters.yearTo !== undefined ||
    filters.minRating !== undefined ||
    filters.minVotes !== undefined ||
    (filters.genre !== undefined && genreIndex < 0)
  )
    return undefined;
  return {
    genre: genreIndex < 0 ? 0 : 2 ** genreIndex,
    mediaType:
      filters.mediaType === 'movie' ? 77 : filters.mediaType === 'tv' ? 84 : 0,
  };
}

function replaceSlot(
  column: string,
  width: number,
  row: string,
  payload: string
) {
  const offset = `${slot(row)} * ${width}`;
  return `CAST(substr(${column}, 1, ${offset}) || ${payload} ||
    substr(${column}, ${offset} + ${width} + 1) AS BLOB)`;
}

const insert = `
  INSERT INTO smart_vector_blocks(block, rows, metadata, vectors)
  SELECT ${block('new')}, 1,
    ${replaceSlot(`zeroblob(${metadataBytes * packedVectorRows})`, metadataBytes, 'new', metadata('new'))},
    ${replaceSlot(`zeroblob(${packedVectorDimensions * packedVectorRows})`, packedVectorDimensions, 'new', vector('new'))}
  WHERE new.id > 0
  ON CONFLICT(block) DO UPDATE SET
    rows = rows + (substr(metadata, ${slot('new')} * ${metadataBytes} + 5, 1) = x'00'),
    metadata = ${replaceSlot('metadata', metadataBytes, 'new', metadata('new'))},
    vectors = ${replaceSlot('vectors', packedVectorDimensions, 'new', vector('new'))};`;
const remove = `
  DELETE FROM smart_vector_blocks WHERE old.id > 0 AND block = ${block('old')} AND rows = 1;
  UPDATE smart_vector_blocks SET rows = rows - 1,
    metadata = ${replaceSlot('metadata', metadataBytes, 'old', `zeroblob(${metadataBytes})`)},
    vectors = ${replaceSlot('vectors', packedVectorDimensions, 'old', `zeroblob(${packedVectorDimensions})`)}
  WHERE old.id > 0 AND block = ${block('old')};`;
const advance = `UPDATE smart_state SET value = value + 1 WHERE key = 'packedVectorGeneration';`;

// Stock SQLite triggers keep writes from other connections in sync too.
// Readers and writers see the row layout and its packed blocks in one snapshot.
export const installPackedVectors = `
  CREATE TABLE IF NOT EXISTS smart_vector_blocks (
    block INTEGER PRIMARY KEY,
    rows INTEGER NOT NULL CHECK(rows BETWEEN 1 AND ${packedVectorRows}),
    metadata BLOB NOT NULL CHECK(length(metadata) = ${metadataBytes * packedVectorRows}),
    vectors BLOB NOT NULL CHECK(length(vectors) = ${packedVectorDimensions * packedVectorRows})
  );
  INSERT OR IGNORE INTO smart_vector_blocks(block, rows, metadata, vectors)
  WITH RECURSIVE slots(i) AS (
    VALUES(0) UNION ALL SELECT i+1 FROM slots WHERE i+1 < ${packedVectorRows}
  ), blocks AS (
    SELECT DISTINCT ${block('smart_vectors')} AS block FROM smart_vectors WHERE id > 0
  )
  SELECT b.block, count(v.id),
    CAST(group_concat(CASE WHEN v.id IS NULL THEN zeroblob(${metadataBytes})
      ELSE ${metadata('v')} END, '' ORDER BY s.i) AS BLOB),
    CAST(group_concat(${vector('v')}, '' ORDER BY s.i) AS BLOB)
  FROM blocks b CROSS JOIN slots s
  LEFT JOIN smart_vectors v ON v.id = b.block * ${packedVectorRows} + s.i + 1
  WHERE NOT EXISTS (SELECT 1 FROM smart_state WHERE key = 'packedVectorGeneration')
  GROUP BY b.block;
  INSERT OR IGNORE INTO smart_state(key, value) VALUES ('packedVectorGeneration', '0');
  CREATE TRIGGER IF NOT EXISTS smart_vector_blocks_insert
  AFTER INSERT ON smart_vectors WHEN new.id > 0 BEGIN
    ${insert}
    ${advance}
  END;
  CREATE TRIGGER IF NOT EXISTS smart_vector_blocks_delete
  AFTER DELETE ON smart_vectors WHEN old.id > 0 BEGIN
    ${remove}
    ${advance}
  END;
  CREATE TRIGGER IF NOT EXISTS smart_vector_blocks_update
  AFTER UPDATE OF vector, voteCount, mediaType, genres ON smart_vectors
  WHEN new.id = old.id AND new.id > 0 AND
    (new.vector IS NOT old.vector OR new.voteCount IS NOT old.voteCount
      OR new.mediaType IS NOT old.mediaType OR new.genres IS NOT old.genres) BEGIN
    UPDATE smart_vector_blocks SET
      metadata = ${replaceSlot('metadata', metadataBytes, 'new', metadata('new'))},
      vectors = CASE WHEN new.vector IS old.vector THEN vectors ELSE
        ${replaceSlot('vectors', packedVectorDimensions, 'new', vector('new'))} END
    WHERE block = ${block('new')};
    ${advance}
  END;
  CREATE TRIGGER IF NOT EXISTS smart_vector_blocks_move
  AFTER UPDATE OF id ON smart_vectors WHEN new.id != old.id BEGIN
    ${remove}
    ${insert}
    ${advance}
  END;
`;
