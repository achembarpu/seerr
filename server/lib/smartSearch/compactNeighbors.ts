import { lstat, open } from 'node:fs/promises';
import sqlite3 from 'sqlite3';
import type { SmartMediaType } from './types';

export type CompactHead = { epoch: string; sequence: number; token: string };
type Hit = { id: number; score: number };
type Meta = { epoch: string; sequence: number; token: string };
const partitions = 4;
const maxDelta = 4096;
const maxOverfetch = 128;
const applicationId = 0x53434e31;

const connect = (filename: string, flags: number) =>
  new Promise<sqlite3.Database>((resolve, reject) => {
    const db = new sqlite3.Database(filename, flags, (error) => {
      if (error) reject(error);
      else {
        db.configure('busyTimeout', 3000);
        resolve(db);
      }
    });
  });
const all = <T>(
  db: sqlite3.Database,
  sql: string,
  values: (string | number | Buffer)[] = []
) =>
  new Promise<T[]>((resolve, reject) =>
    db.all<T>(sql, values, (error, rows) =>
      error ? reject(error) : resolve(rows)
    )
  );
const run = (
  db: sqlite3.Database,
  sql: string,
  values: (string | number | Buffer)[] = []
) =>
  new Promise<void>((resolve, reject) =>
    db.run(sql, values, (error) => (error ? reject(error) : resolve()))
  );
const close = (db: sqlite3.Database) =>
  new Promise<void>((resolve) => db.close(() => resolve()));
const settleAll = async <T>(work: Promise<T>[]): Promise<T[]> => {
  const results = await Promise.allSettled(work);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
};

/** A disposable, exact projection of the existing vectors, never the source of truth. */
export class CompactNeighbors {
  private readonly filename: string;
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closing = false;
  private reschedule = false;

  constructor(
    private readonly source: string,
    private readonly extension: string
  ) {
    this.filename = `${source}.neighbors-v1.sqlite3`;
  }

  schedule(delay = 3000): void {
    if (this.closing) return;
    if (this.pending) {
      this.reschedule = true;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sync().catch(() => undefined);
    }, delay);
    this.timer.unref();
  }

  async sync(): Promise<void> {
    if (this.closing) return;
    if (this.pending) return this.pending;
    const work = this.synchronize();
    this.pending = work;
    try {
      await work;
    } finally {
      if (this.pending === work) this.pending = undefined;
      if (this.reschedule && !this.closing) {
        this.reschedule = false;
        this.schedule();
      }
    }
  }

  private async synchronize(): Promise<void> {
    let newFile = false;
    try {
      const file = await open(this.filename, 'wx', 0o600);
      await file.close();
      newFile = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await lstat(this.filename);
      if (!info.isFile() || info.isSymbolicLink())
        throw new Error('Invalid compact index file');
      // A crash may leave our reserved file empty before SQLite writes its
      // header. Never initialize an existing nonempty, unrelated database.
      newFile = info.size === 0 && (info.mode & 0o777) === 0o600;
    }
    const db = await connect(this.source, sqlite3.OPEN_READWRITE);
    let transaction = false;
    try {
      await run(db, 'ATTACH DATABASE ? AS compact', [this.filename]);
      const [identity] = await all<{ application_id: number }>(
        db,
        'PRAGMA compact.application_id'
      );
      if (newFile && identity?.application_id === 0) {
        // Set this before writing the application ID, which creates the header.
        await run(db, 'PRAGMA compact.page_size=32768');
        await run(db, `PRAGMA compact.application_id=${applicationId}`);
      } else if (identity?.application_id !== applicationId)
        throw new Error('Unrecognized compact index');
      await all(db, 'PRAGMA compact.journal_mode=WAL');
      await run(
        db,
        `CREATE TABLE IF NOT EXISTS compact.vectors (
        id INTEGER PRIMARY KEY, voteCount REAL NOT NULL, mediaType TEXT NOT NULL, vector BLOB NOT NULL
      )`
      );
      await run(
        db,
        `CREATE TABLE IF NOT EXISTS compact.metadata (
        id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, sequence INTEGER NOT NULL, token TEXT NOT NULL
      )`
      );
      await run(db, 'BEGIN');
      transaction = true;
      const [head] = await all<{
        epoch: string;
        sequence: number;
        oldest: number;
        token: string | null;
      }>(
        db,
        `SELECT
        (SELECT value FROM main.smart_state WHERE key='compactEpoch') AS epoch,
        COALESCE((SELECT MAX(seq) FROM main.smart_neighbor_changes), 0) AS sequence,
        COALESCE((SELECT MIN(seq) FROM main.smart_neighbor_changes), 0) AS oldest,
        (SELECT token FROM main.smart_neighbor_lineage WHERE seq=(SELECT MAX(seq) FROM main.smart_neighbor_changes)) AS token`
      );
      if (!head?.epoch || (head.sequence && !head.token))
        throw new Error('Missing source lineage');
      const [previous] = await all<Meta>(
        db,
        'SELECT epoch, sequence, token FROM compact.metadata WHERE id=1'
      );
      const token = head.token ?? '';
      if (
        previous?.epoch === head.epoch &&
        previous.sequence === head.sequence &&
        previous.token === token
      ) {
        await run(db, 'COMMIT');
        transaction = false;
        return;
      }
      let incremental =
        !!previous &&
        previous.epoch === head.epoch &&
        previous.sequence <= head.sequence;
      if (incremental && previous.sequence === head.sequence)
        incremental = previous.token === token;
      else if (incremental && previous.sequence === 0)
        incremental = head.oldest <= 1 && previous.token === '';
      else if (incremental) {
        const [ancestor] = await all<{ token: string }>(
          db,
          'SELECT token FROM main.smart_neighbor_lineage WHERE seq=?',
          [previous.sequence]
        );
        incremental = ancestor?.token === previous.token;
      }
      if (
        incremental &&
        previous &&
        head.sequence - previous.sequence > maxDelta
      )
        incremental = false;
      if (!incremental) {
        await run(db, 'DELETE FROM compact.vectors');
        await run(
          db,
          `INSERT INTO compact.vectors(id,voteCount,mediaType,vector)
          SELECT id,voteCount,mediaType,vector FROM main.smart_documents ORDER BY id`
        );
      } else if (previous && previous.sequence < head.sequence) {
        await run(
          db,
          `DELETE FROM compact.vectors WHERE id IN
          (SELECT id FROM main.smart_neighbor_changes WHERE seq>?)`,
          [previous.sequence]
        );
        await run(
          db,
          `INSERT INTO compact.vectors(id,voteCount,mediaType,vector)
          SELECT id,voteCount,mediaType,vector FROM main.smart_documents WHERE id IN
          (SELECT id FROM main.smart_neighbor_changes WHERE seq>?)`,
          [previous.sequence]
        );
      }
      await run(
        db,
        `INSERT INTO compact.metadata(id,epoch,sequence,token) VALUES(1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence,token=excluded.token`,
        [head.epoch, head.sequence, token]
      );
      await run(db, 'COMMIT');
      transaction = false;
    } finally {
      if (transaction) await run(db, 'ROLLBACK').catch(() => undefined);
      await close(db);
    }
  }

  async search(
    vectors: readonly Buffer[],
    type: SmartMediaType | undefined,
    limit: number,
    head: CompactHead,
    bonuses: Buffer,
    changesSince?: (
      previous: CompactHead
    ) => Promise<ReadonlySet<number> | undefined>
  ): Promise<Hit[][] | undefined> {
    if (
      this.closing ||
      !vectors.length ||
      vectors.length > 8 ||
      limit > 1024 ||
      vectors.some((v) => !v.length || v.length !== vectors[0].length)
    )
      return undefined;
    const dbs: sqlite3.Database[] = [];
    try {
      for (let i = 0; i < partitions; i++)
        dbs.push(await connect(this.filename, sqlite3.OPEN_READONLY));
      await settleAll(
        dbs.map(async (db) => {
          await new Promise<void>((resolve, reject) =>
            db.loadExtension(this.extension, (error) =>
              error ? reject(error) : resolve()
            )
          );
          await all(db, 'PRAGMA mmap_size=2147418112');
          await run(db, 'BEGIN');
        })
      );
      const identities = await settleAll(
        dbs.map(
          async (db) =>
            (
              await all<{ application_id: number }>(db, 'PRAGMA application_id')
            )[0]
        )
      );
      if (
        identities.some(
          (identity) => identity?.application_id !== applicationId
        )
      )
        return undefined;
      // Reading metadata pins each connection's SQLite snapshot. Every one
      // must match the source snapshot before any of its results can be used.
      const metadata = await settleAll(
        dbs.map(
          async (db) =>
            (
              await all<Meta>(
                db,
                'SELECT epoch,sequence,token FROM metadata WHERE id=1'
              )
            )[0]
        )
      );
      const generation = metadata[0];
      if (
        !generation ||
        metadata.some(
          (m) =>
            !m ||
            m.epoch !== generation.epoch ||
            m.sequence !== generation.sequence ||
            m.token !== generation.token
        )
      )
        return undefined;
      let changed: ReadonlySet<number> | undefined;
      if (
        generation.epoch !== head.epoch ||
        generation.sequence !== head.sequence ||
        generation.token !== head.token
      ) {
        this.schedule(0);
        changed = await changesSince?.(generation);
        if (!changed) return undefined;
      }
      // Fetch enough extra candidates to cover every changed or deleted row.
      // For a larger delta, exclude its IDs in SQLite instead of overfetching.
      // The caller re-scores the changed rows against its source snapshot.
      const excluded =
        changed && changed.size > maxOverfetch
          ? JSON.stringify([...changed])
          : undefined;
      const candidateLimit = limit + (excluded ? 0 : (changed?.size ?? 0));
      if (candidateLimit > 1024) return undefined;
      const [max] = await all<{ id: number | null }>(
        dbs[0],
        'SELECT MAX(id) AS id FROM vectors'
      );
      if (max.id === null) return vectors.map(() => []);
      if (!Number.isSafeInteger(max.id) || max.id < 0) return undefined;
      const query = Buffer.concat(vectors);
      const rows = await settleAll(
        dbs.map(
          async (db, i) =>
            (
              await all<{ hits: Buffer | null }>(
                db,
                `SELECT seerr_top_batch(?, ?, ?, vector, voteCount, id, ?) AS hits
          FROM vectors WHERE id>? AND id<=?${type ? ' AND mediaType=?' : ''}${excluded ? ' AND id NOT IN (SELECT value FROM json_each(?))' : ''}`,
                [
                  query,
                  vectors[0].length,
                  candidateLimit,
                  bonuses,
                  Math.floor((max.id! * i) / partitions),
                  Math.floor((max.id! * (i + 1)) / partitions),
                  ...(type ? [type] : []),
                  ...(excluded ? [excluded] : []),
                ]
              )
            )[0]
        )
      );
      const groups: Hit[][] = vectors.map(() => []);
      const ids = new Set<number>();
      for (const row of rows) {
        if (!row?.hits) continue;
        const hits = row.hits;
        let offset = 0;
        for (const group of groups) {
          if (offset + 4 > hits.length)
            throw new Error('Invalid compact result');
          const count = hits.readUInt32LE(offset);
          offset += 4;
          if (count > candidateLimit || offset + count * 16 > hits.length)
            throw new Error('Invalid compact result');
          for (let i = 0; i < count; i++) {
            const id = Number(hits.readBigInt64LE(offset));
            const score = hits.readDoubleLE(offset + 8);
            offset += 16;
            if (!Number.isSafeInteger(id) || !Number.isFinite(score))
              throw new Error('Invalid compact result');
            if (!changed?.has(id)) {
              group.push({ id, score });
              ids.add(id);
            }
          }
        }
        if (offset !== hits.length) throw new Error('Invalid compact result');
      }
      const values = [...ids];
      const scores = new Map<number, number>();
      for (let i = 0; i < values.length; i += 500) {
        const batch = values.slice(i, i + 500);
        const found = await all<{ id: number; bonus: number }>(
          dbs[0],
          `SELECT id,seerr_votes(?,voteCount) AS bonus FROM vectors WHERE id IN (${batch.map(() => '?').join(',')})`,
          [bonuses, ...batch]
        );
        for (const { id, bonus } of found) scores.set(id, bonus);
      }
      if (scores.size !== ids.size)
        throw new Error('Missing compact candidates');
      return groups.map((group) =>
        group
          .sort(
            (a, b) =>
              b.score + scores.get(b.id)! - (a.score + scores.get(a.id)!) ||
              a.id - b.id
          )
          .slice(0, limit)
      );
    } catch {
      this.schedule();
      return undefined;
    } finally {
      await Promise.all(
        dbs.map(async (db) => {
          await run(db, 'ROLLBACK').catch(() => undefined);
          await close(db);
        })
      );
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    await this.pending?.catch(() => undefined);
  }
}
