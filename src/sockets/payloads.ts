import { z } from 'zod';

export const idSchema = z.string().trim().min(1);

export const clientTempIdSchema = z.string().trim().min(1).max(200);

export function readClientTempId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }

  const parsed = clientTempIdSchema.safeParse((payload as { clientTempId?: unknown }).clientTempId);
  return parsed.success ? parsed.data : undefined;
}

export const roomIdPayloadSchema = z.object({
  roomId: idSchema,
});
