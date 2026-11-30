import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

export function elapsedMsSql(since: SQLWrapper, until: SQLWrapper | string): SQL {
  return sql`MAX(0, CAST(ROUND((julianday(${until}) - julianday(${since})) * 86400000) AS INTEGER))`;
}
