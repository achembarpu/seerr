import type { MigrationInterface, QueryRunner } from 'typeorm';
import { Table } from 'typeorm';

export class CreatePlexWatchHistory1795665600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.createTable(
      new Table({
        name: 'plex_watch_history',
        columns: [
          { name: 'userId', type: 'integer', isPrimary: true },
          { name: 'plexId', type: 'integer' },
          { name: 'serverId', type: 'varchar' },
          { name: 'revision', type: 'varchar' },
          { name: 'lastSyncAt', type: 'varchar', isNullable: true },
          { name: 'failed', type: 'boolean', default: false },
          { name: 'titles', type: 'text' },
        ],
        foreignKeys: [
          {
            columnNames: ['userId'],
            referencedTableName: 'user',
            referencedColumnNames: ['id'],
            onDelete: 'CASCADE',
          },
        ],
      })
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('plex_watch_history');
  }
}
