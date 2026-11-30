import { randomUUID } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import { realtimeCommitments } from '../../database/schema.js';
import type * as schema from '../../database/schema.js';
import type { CommitmentKind } from './quota.policy.js';

export class RealtimeCommitmentRepository {
  constructor(private readonly db: LibSQLDatabase<typeof schema>) {}

  async pendingBytes(afterMs: number): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${realtimeCommitments.bytes}), 0)` })
      .from(realtimeCommitments)
      .where(gt(realtimeCommitments.expiresAt, afterMs));
    return Number(row?.total ?? 0);
  }

  async liveCount(userId: string, nowMs: number, kind: CommitmentKind): Promise<number> {
    return this.db.$count(
      realtimeCommitments,
      and(eq(realtimeCommitments.userId, userId), eq(realtimeCommitments.kind, kind), gt(realtimeCommitments.expiresAt, nowMs)),
    );
  }

  async add(commitment: { userId: string; bytes: number; expiresAt: number; kind: CommitmentKind }, settledBeforeMs: number): Promise<string> {
    const id = randomUUID();
    await this.db.batch([
      this.db.delete(realtimeCommitments).where(lte(realtimeCommitments.expiresAt, settledBeforeMs)),
      this.db.insert(realtimeCommitments).values({ id, ...commitment }),
    ]);
    return id;
  }

  async remove(id: string): Promise<void> {
    await this.db.delete(realtimeCommitments).where(eq(realtimeCommitments.id, id));
  }
}
