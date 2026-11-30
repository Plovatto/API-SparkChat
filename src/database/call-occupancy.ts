import { sql, type SQL } from 'drizzle-orm';

export function noOpenCall(userIds: string[]): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM calls AS open_call WHERE open_call.state != 'ended' AND (open_call.caller_id IN ${userIds} OR open_call.callee_id IN ${userIds}))`;
}

export function noLiveGroupParticipation(userIds: string[]): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM group_call_participants AS live_participant WHERE live_participant.left_at IS NULL AND live_participant.user_id IN ${userIds})`;
}
