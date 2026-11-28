import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DataSource } from 'typeorm';
import { AddWatchHistoryTmdbIndexing1796000000000 } from './AddWatchHistoryTmdbIndexing';

it('preserves existing watch history while defaulting remote indexing to off', async () => {
  const dataSource = await new DataSource({
    type: 'sqlite',
    database: ':memory:',
  }).initialize();
  const runner = dataSource.createQueryRunner();
  try {
    await runner.query(
      'CREATE TABLE plex_watch_history (userId INTEGER PRIMARY KEY, titles TEXT NOT NULL)'
    );
    await runner.query(
      "INSERT INTO plex_watch_history(userId, titles) VALUES (7, '[]')"
    );
    const migration = new AddWatchHistoryTmdbIndexing1796000000000();
    await migration.up(runner);
    assert.deepEqual(
      await runner.query(
        'SELECT userId, titles, indexWithTmdb FROM plex_watch_history'
      ),
      [{ userId: 7, titles: '[]', indexWithTmdb: 0 }]
    );
    await migration.down(runner);
    assert.deepEqual(
      await runner.query('SELECT userId, titles FROM plex_watch_history'),
      [{ userId: 7, titles: '[]' }]
    );
  } finally {
    await runner.release();
    await dataSource.destroy();
  }
});
