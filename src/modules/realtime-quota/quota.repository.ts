import { randomUUID } from 'node:crypto';
import { eq, gt, lte, sql } from 'drizzle-orm';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import { realtimeCommitments } from '../../database/schema.js';
import type * as schema from '../../database/schema.js';

export class RealtimeCommitmentRepository {
  constructor(private readonly db: LibSQLDatabase<typeof schema>) {}

  async pendingBytes(nowMs: number): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${realtimeCommitments.bytes}), 0)` })
      .from(realtimeCommitments)
      .where(gt(realtimeCommitments.expiresAt, nowMs));
    return Number(row?.total ?? 0);
  }

  async add(bytes: number, nowMs: number, expiresAt: number): Promise<string> {
    const id = randomUUID();
    await this.db.batch([
      this.db.delete(realtimeCommitments).where(lte(realtimeCommitments.expiresAt, nowMs)),
      this.db.insert(realtimeCommitments).values({ id, bytes, expiresAt }),
    ]);
    return id;
  }

  async remove(id: string): Promise<void> {
    await this.db.delete(realtimeCommitments).where(eq(realtimeCommitments.id, id));
  }
}
