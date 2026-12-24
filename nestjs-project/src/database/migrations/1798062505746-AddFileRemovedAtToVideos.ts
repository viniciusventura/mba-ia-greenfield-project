import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFileRemovedAtToVideos1798062505746 implements MigrationInterface {
  name = 'AddFileRemovedAtToVideos1798062505746';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" ADD "file_removed_at" TIMESTAMP`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" DROP COLUMN "file_removed_at"`,
    );
  }
}
