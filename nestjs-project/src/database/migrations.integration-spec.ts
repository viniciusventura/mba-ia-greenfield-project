import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { Video } from '../videos/entities/video.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1798038581818 } from './migrations/1798038581818-CreateVideos';
import { AddFileRemovedAtToVideos1798062505746 } from './migrations/1798062505746-AddFileRemovedAtToVideos';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'users',
  'channels',
  'refresh_tokens',
  'verification_tokens',
  'videos',
];

const MANAGED_ENUMS = [
  'verification_tokens_type_enum',
  'videos_failure_type_enum',
  'videos_status_enum',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, Video, RefreshToken, VerificationToken],
      {
        synchronize: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1798038581818,
          AddFileRemovedAtToVideos1798062505746,
        ],
      },
    );

    await dataSource.initialize();

    // One at a time: concurrent drops of tables linked by foreign keys deadlock.
    for (const table of [...MANAGED_TABLES, 'migrations']) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }
    // Dropping a table does not drop the enum type its column used.
    for (const enumType of MANAGED_ENUMS) {
      await dataSource.query(`DROP TYPE IF EXISTS "${enumType}"`);
    }
  });

  afterAll(async () => {
    // The revert tests undo migrations, leaving tables missing.
    // Re-apply so the shared DB is fully migrated when subsequent suites run.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  async function existingTables(): Promise<string[]> {
    const rows = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    return rows.map((row) => row.table_name);
  }

  async function existingEnums(): Promise<string[]> {
    const rows = await dataSource.query<{ typname: string }[]>(
      `SELECT typname FROM pg_type
       WHERE typname = ANY($1::text[])
       ORDER BY typname`,
      [MANAGED_ENUMS],
    );
    return rows.map((row) => row.typname);
  }

  it('should apply all migrations and create all tables and enums', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(4);
    expect(await existingTables()).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'videos',
    ]);
    expect(await existingEnums()).toEqual(MANAGED_ENUMS);
  });

  it('should leave no difference between the migrations and the entities', async () => {
    const { upQueries } = await dataSource.driver.createSchemaBuilder().log();

    expect(upQueries.map((q) => q.query)).toEqual([]);
  });

  it('should revert the videos migrations and remove their table and enums', async () => {
    const videoColumns = async () => {
      const rows = await dataSource.query<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'videos'`,
      );
      return rows.map((row) => row.column_name);
    };
    expect(await videoColumns()).toContain('file_removed_at');

    await dataSource.undoLastMigration();

    expect(await videoColumns()).toContain('status');
    expect(await videoColumns()).not.toContain('file_removed_at');

    await dataSource.undoLastMigration();

    expect(await existingTables()).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
    ]);
    expect(await existingEnums()).toEqual(['verification_tokens_type_enum']);
  });

  it('should revert the auth migration and remove token tables', async () => {
    await dataSource.undoLastMigration();

    expect(await existingTables()).toEqual(['channels', 'users']);
    expect(await existingEnums()).toEqual([]);
  });
});
