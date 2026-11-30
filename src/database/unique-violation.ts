export function isUniqueViolation(error: unknown, column?: string): boolean {
  const needle = (column ? `unique constraint failed: ${column}` : 'unique constraint failed').toLowerCase();
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current.message.toLowerCase().includes(needle)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}
