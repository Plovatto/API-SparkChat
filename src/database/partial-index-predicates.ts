import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

interface CredentialSweepColumns {
  state: SQLWrapper;
  turnRevokedAt: SQLWrapper;
  turnUsername: SQLWrapper;
  calleeTurnUsername: SQLWrapper;
}

export function endedWithUnrevokedCredentials(columns: CredentialSweepColumns): SQL {
  return sql`${columns.state} = 'ended' and ${columns.turnRevokedAt} is null and (${columns.turnUsername} is not null or ${columns.calleeTurnUsername} is not null)`;
}

export function ringingInvite(columns: { state: SQLWrapper }): SQL {
  return sql`${columns.state} = 'ringing'`;
}

export function pendingSnooze(columns: { snoozeAt: SQLWrapper }): SQL {
  return sql`${columns.snoozeAt} is not null`;
}
