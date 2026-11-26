import type { MigrationInterface, QueryRunner } from 'typeorm';
import { Table } from 'typeorm';

export class CreateRecommendationFeedback1795676400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.createTable(
      new Table({
        name: 'recommendation_feedback',
        columns: [
          { name: 'userId', type: 'integer', isPrimary: true },
          { name: 'mediaType', type: 'varchar', isPrimary: true },
          { name: 'tmdbId', type: 'integer', isPrimary: true },
          { name: 'preference', type: 'varchar' },
          { name: 'updated', type: 'varchar' },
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

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('recommendation_feedback');
  }
}
