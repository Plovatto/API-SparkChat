import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { runMigrations } from '@/database/migrate.js';
import * as schema from '@/database/schema.js';

export interface RecordedStatement {
  sql: string;
  params: unknown[];
}

const TABLE_VALUED_FUNCTIONS = ['json_each', 'json_tree'];

export const LIVE_ROWS_ONLY_INDEXES = ['group_call_sfu_sessions_open_idx', 'group_call_tracks_open_idx'];

export async function createRecordingDb() {
  const statements: RecordedStatement[] = [];
  const client = createClient({ url: ':memory:' });
  const db = drizzle(client, {
    schema,
    logger: {
      logQuery: (sql, params) => {
        statements.push({ sql, params });
      },
    },
  });
  await runMigrations(db);
  statements.length = 0;
  return { db, client, statements };
}

export async function fullTableScans(client: Client, statements: RecordedStatement[]): Promise<string[]> {
  const scans: string[] = [];
  for (const statement of statements) {
    const plan = await client.execute({ sql: `EXPLAIN QUERY PLAN ${statement.sql}`, args: statement.params as never[] });
    for (const row of plan.rows) {
      const detail = (row.detail as string).trim();
      const isScan = detail.startsWith('SCAN ');
      const isTableValuedFunction = TABLE_VALUED_FUNCTIONS.some((name) => detail.startsWith(`SCAN ${name}`));
      const isLiveRowsOnly = LIVE_ROWS_ONLY_INDEXES.some((name) => detail.includes(`INDEX ${name}`));
      if (isScan && !isTableValuedFunction && !isLiveRowsOnly) {
        scans.push(`${detail} <- ${statement.sql}`);
      }
    }
  }
  return scans;
}
