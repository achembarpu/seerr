import type { MigrationInterface, QueryRunner } from 'typeorm';
import { TableColumn } from 'typeorm';

export class AddWatchHistoryTmdbIndexing1796000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'plex_watch_history',
      new TableColumn({
        name: 'indexWithTmdb',
        type: 'boolean',
        default: false,
      })
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('plex_watch_history', 'indexWithTmdb');
  }
}
