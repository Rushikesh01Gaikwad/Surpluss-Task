import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { loadConfig } from '../config/env';

const MIGRATION_LOCK_KEY = 84729103;

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;

  constructor() {
    const config = loadConfig();
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.runMigrations();
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  async withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createDedicatedClient(): Promise<PoolClient> {
    return this.pool.connect();
  }

  async notify(channel: string): Promise<void> {
    try {
      await this.pool.query(`SELECT pg_notify($1, '1')`, [channel]);
    } catch (error) {
      this.logger.warn(
        `Failed to send NOTIFY on ${channel}: ${(error as Error).message}`,
      );
    }
  }

  async runMigrations(): Promise<void> {
    const migrationsDir = this.resolveMigrationsDir();
    const files = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

      for (const file of files) {
        const tableCheck = await client.query<{ exists: boolean }>(
          `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`,
        );

        let alreadyApplied = false;
        if (tableCheck.rows[0]?.exists) {
          const applied = await client.query(
            `SELECT 1 FROM schema_migrations WHERE filename = $1`,
            [file],
          );
          alreadyApplied = (applied.rowCount ?? 0) > 0;
        }

        if (alreadyApplied) {
          continue;
        }

        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        this.logger.log(`Applying database migration: ${file}`);
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING`,
            [file],
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }
    } finally {
      await client
        .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
        .catch(() => undefined);
      client.release();
    }
  }

  private resolveMigrationsDir(): string {
    const candidates = [
      path.join(__dirname, 'migrations'),
      path.join(process.cwd(), 'src', 'database', 'migrations'),
      path.join(process.cwd(), 'dist', 'database', 'migrations'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    throw new Error(
      `Migrations directory not found. Checked: ${candidates.join(', ')}`,
    );
  }
}
