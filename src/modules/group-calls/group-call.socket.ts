import { z } from 'zod';
import { registerClientEvents, registerServerEvents } from '../../docs/socket-registry.js';
import type { AppSocket } from '../../sockets/events.js';
import { callIdSchema, createSequentialHandler, deviceSchema, kindSchema, mediaStateSchema } from '../calls/index.js';
import type { GroupCallService } from './group-call.service.js';

export interface GroupCallSocketDeps {
  groupCallService: GroupCallService;
}

const startPayloadSchema = z.object({ callId: callIdSchema, roomId: z.string().trim().min(1), kind: kindSchema, device: deviceSchema });
const joinPayloadSchema = z.object({ callId: callIdSchema, device: deviceSchema });
const callIdPayloadSchema = z.object({ callId: callIdSchema });
const heartbeatPayloadSchema = z.object({
  callId: callIdSchema,
  device: deviceSchema,
  relayed: z.boolean().optional().openapi({ description: 'Rota atual da mídia deste aparelho na conexão direta' }),
  media: mediaStateSchema.optional(),
});
const syncPayloadSchema = z.object({ device: deviceSchema.optional() }).optional();

const originSchema = z.enum(['room', 'private']);
const topologySchema = z.enum(['direct', 'sfu', 'to-direct']);
const degradeSchema = z.enum(['none', 'video-low', 'audio-only']);
const endReasonSchema = z.enum(['completed', 'alone', 'max-duration', 'server-restart', 'quota-exhausted', 'cancelled']);
const leftReasonSchema = z.enum(['left', 'removed', 'connection-lost', 'lease-expired', 'blocked']);

registerClientEvents('group-calls', {
  'group-call:start': startPayloadSchema,
  'group-call:join': joinPayloadSchema,
  'group-call:decline': callIdPayloadSchema,
  'group-call:leave': callIdPayloadSchema,
  'group-call:heartbeat': heartbeatPayloadSchema,
  'group-call:sync': syncPayloadSchema,
});

registerServerEvents(
  'group-calls',
  ['group-call:incoming', 'group-call:state', 'group-call:ended', 'group-call:left', 'group-call:transferred', 'group-call:ring-ended'],
  {
    'group-call:incoming': z.object({
      callId: callIdSchema,
      origin: originSchema,
      roomId: z.string().nullable(),
      kind: kindSchema,
      invitedBy: z.string(),
      envelope: z.string().optional(),
      ringExpiresAt: z.string(),
    }),
    'group-call:state': z
      .object({
        callId: callIdSchema,
        origin: originSchema,
        roomId: z.string().nullable(),
        kind: kindSchema,
        topology: topologySchema,
        epoch: z.number().int(),
        createdAt: z.string(),
        degrade: degradeSchema,
        participants: z.array(
          z.object({
            userId: z.string(),
            joinedAt: z.string(),
            live: z.boolean().openapi({ description: 'true enquanto o aparelho vinculado a esta participação segue conectado' }),
            media: mediaStateSchema.optional(),
          }),
        ),
        resumable: z.literal(true).optional().openapi({ description: 'Presente quando este aparelho retomou a participação que já era dele' }),
      })
      .nullable(),
    'group-call:ended': z.object({ callId: callIdSchema, reason: endReasonSchema, endedAt: z.string() }),
    'group-call:left': z.object({ callId: callIdSchema, reason: leftReasonSchema }),
    'group-call:transferred': callIdPayloadSchema,
    'group-call:ring-ended': callIdPayloadSchema,
  },
);

export function registerGroupCallSocketHandlers(socket: AppSocket, deps: GroupCallSocketDeps): void {
  const { groupCallService } = deps;
  const handle = createSequentialHandler(socket);

  socket.on('group-call:start', (payload) => {
    handle('group-call:start', (actor) => groupCallService.start(actor, startPayloadSchema.parse(payload)));
  });

  socket.on('group-call:join', (payload) => {
    handle('group-call:join', (actor) => groupCallService.join(actor, joinPayloadSchema.parse(payload)));
  });

  socket.on('group-call:decline', (payload) => {
    handle('group-call:decline', (actor) => groupCallService.decline(actor, callIdPayloadSchema.parse(payload).callId));
  });

  socket.on('group-call:leave', (payload) => {
    handle('group-call:leave', (actor) => groupCallService.leave(actor, callIdPayloadSchema.parse(payload).callId));
  });

  socket.on('group-call:heartbeat', (payload) => {
    handle('group-call:heartbeat', (actor) => {
      const { callId, device, relayed, media } = heartbeatPayloadSchema.parse(payload);
      return groupCallService.heartbeat(actor, { callId, device, ...(relayed === undefined ? {} : { relayed }), ...(media ? { media } : {}) });
    });
  });

  socket.on('group-call:sync', (payload) => {
    handle('group-call:sync', (actor) => {
      const device = syncPayloadSchema.parse(payload)?.device;
      return groupCallService.sync(actor, device ? { device } : {});
    });
  });
}
