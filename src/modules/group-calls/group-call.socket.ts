import { z } from 'zod';
import { registerClientEvents, registerServerEvents } from '../../docs/socket-registry.js';
import type { AppSocket } from '../../sockets/events.js';
import { clientTempIdSchema, readClientTempId } from '../../sockets/payloads.js';
import { runSocketHandler } from '../../sockets/socket-handler.js';
import {
  callIdSchema,
  createSequentialHandler,
  deviceSchema,
  envelopeSchema,
  iceServerSchema,
  kindSchema,
  mediaStateSchema,
  relayedSignalSchema,
  signalPayloadSchema,
} from '../calls/index.js';
import type { GroupCallService } from './group-call.service.js';
import { MAX_GROUP_CALL_PARTICIPANTS, MAX_KEY_ENVELOPE_LENGTH } from './group-call.types.js';

export interface GroupCallSocketDeps {
  groupCallService: GroupCallService;
}

const startPayloadSchema = z.object({ callId: callIdSchema, roomId: z.string().trim().min(1), kind: kindSchema, device: deviceSchema });
const joinPayloadSchema = z.object({ callId: callIdSchema, device: deviceSchema });
const callIdPayloadSchema = z.object({ callId: callIdSchema });
const leavePayloadSchema = callIdPayloadSchema.extend({
  force: z.boolean().optional().openapi({
    description:
      'true ends the participation of this account from any of its signed-in sockets, even while another device holds it live (the "end" action of the other-device notice). Without it, only the bound socket, or any socket once the bound one is gone, may leave',
  }),
});
const groupMediaStateSchema = mediaStateSchema
  .extend({
    screen: z.boolean().optional().openapi({
      description:
        'true while this device shares its screen; absent or false otherwise. Only one participant shares at a time: while another participant shares (flag or SFU screen track), true is stored as false, the rest of the heartbeat still applies and the error event answers with groupCall.screenBusy',
    }),
  })
  .openapi({ description: 'Estado do microfone, da câmera e do compartilhamento de tela deste aparelho, repassado a todos os participantes em group-call:state' });
const heartbeatPayloadSchema = z.object({
  callId: callIdSchema,
  device: deviceSchema,
  relayed: z.boolean().optional().openapi({ description: 'Current media route of this device in the direct topology. true counts relay time and false pauses the count; the TURN credentials stay valid while the device is in the direct call' }),
  media: groupMediaStateSchema.optional(),
});
const syncPayloadSchema = z.object({ device: deviceSchema.optional() }).optional();

const keyEnvelopeSchema = z
  .string()
  .min(1)
  .max(MAX_KEY_ENVELOPE_LENGTH)
  .openapi({ description: 'Chave de mídia de quem envia, cifrada para um destinatário; texto opaco para o servidor, no máximo 2 KB' });
const epochSchema = z.number().int().nonnegative();
const keysPayloadSchema = z.object({
  callId: callIdSchema,
  epoch: epochSchema,
  envelopes: z
    .array(z.object({ to: z.string().trim().min(1), envelope: keyEnvelopeSchema }))
    .min(1)
    .max(MAX_GROUP_CALL_PARTICIPANTS - 1)
    .refine((envelopes) => new Set(envelopes.map((entry) => entry.to)).size === envelopes.length),
});
const topologyReadyPayloadSchema = z.object({ callId: callIdSchema, topology: z.enum(['direct', 'sfu']) });
const invitePayloadSchema = z.object({
  callId: callIdSchema.openapi({ description: 'Chamada em grupo particular em que quem convida está, ou a chamada 1:1 ativa dele' }),
  inviteeId: z.string().trim().min(1),
  envelope: envelopeSchema,
  device: deviceSchema,
  clientTempId: clientTempIdSchema.optional().openapi({ description: 'Echoed in the error event when this invite fails; the client sends the invitee id' }),
});

const originSchema = z.enum(['room', 'private']);
const topologySchema = z.enum(['direct', 'sfu', 'to-direct']);
const degradeSchema = z.enum(['none', 'video-low']);
const roomCallSchema = z.object({
  callId: callIdSchema,
  kind: kindSchema,
  participants: z.array(z.string()).openapi({ description: 'Ids de quem está na chamada agora, na ordem em que entraram' }),
  startedAt: z.string(),
});
const endReasonSchema = z.enum(['completed', 'alone', 'max-duration', 'server-restart', 'quota-exhausted', 'cancelled']);
const leftReasonSchema = z.enum(['left', 'removed', 'connection-lost', 'lease-expired', 'blocked']);
const sourceIdSchema = z.string().openapi({ description: 'Opaque id of a track this participant publishes on the SFU' });
const sourcesSchema = z
  .object({
    audio: sourceIdSchema.optional(),
    camera: sourceIdSchema.optional(),
    screen: sourceIdSchema.optional(),
    screenAudio: sourceIdSchema.optional().openapi({ description: 'Audio of the screen share; present only while this participant also publishes screen' }),
  })
  .openapi({
    description:
      'Tracks this participant publishes on the SFU right now, one opaque id per kind. An id stays the same across broadcasts and changes on every publish and every SFU session restart, so a new id means the track must be pulled again. Absent while nothing is published',
  });

registerClientEvents('group-calls', {
  'group-call:start': startPayloadSchema,
  'group-call:join': joinPayloadSchema,
  'group-call:decline': callIdPayloadSchema,
  'group-call:leave': leavePayloadSchema,
  'group-call:unload': callIdPayloadSchema.openapi({ description: 'Enviado pela aba que está na chamada ao fechar (pagehide), sem resposta. Vale só do socket vinculado à participação; os outros são ignorados em silêncio. Se o mesmo vínculo continuar depois do prazo (5 minutos na topologia direct, 30 segundos no SFU, escolhido quando o evento chega), o servidor tira o participante como um group-call:leave deste aparelho' }),
  'group-call:heartbeat': heartbeatPayloadSchema,
  'group-call:sync': syncPayloadSchema,
  'group-call:signal': signalPayloadSchema,
  'group-call:keys': keysPayloadSchema,
  'group-call:topology-ready': topologyReadyPayloadSchema,
  'group-call:ice-servers': callIdPayloadSchema,
  'group-call:invite': invitePayloadSchema,
  'group-call:candidates': callIdPayloadSchema,
  'group-call:availability': null,
  'group-call:room-calls': null,
});

registerServerEvents(
  'group-calls',
  [
    'group-call:incoming',
    'group-call:state',
    'group-call:ended',
    'group-call:left',
    'group-call:transferred',
    'group-call:ring-ended',
    'group-call:signal',
    'group-call:keys',
    'group-call:ice-servers-result',
    'group-call:candidates-result',
    'group-call:invite-update',
    'group-call:upgraded',
    'group-call:availability',
    'group-call:room-status',
    'group-call:room-calls-result',
  ],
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
            nickname: z.string().openapi({ description: 'Apelido do participante; vazio se a conta não for encontrada' }),
            avatar: z.number().int().openapi({ description: 'Índice do avatar padrão do participante; 0 se a conta não for encontrada' }),
            joinedAt: z.string(),
            live: z.boolean().openapi({ description: 'true enquanto o aparelho vinculado a esta participação segue conectado' }),
            media: groupMediaStateSchema
              .extend({ screen: z.literal(true).optional().openapi({ description: 'Presente só enquanto este participante compartilha a tela' }) })
              .optional()
              .openapi({ description: 'Último estado de microfone, câmera e tela informado no heartbeat. Ausente enquanto ele não informou' }),
            sources: sourcesSchema.optional(),
          }),
        ),
        resumable: z.literal(true).optional().openapi({ description: 'Presente quando este aparelho retomou a participação que já era dele' }),
      })
      .nullable()
      .openapi({
        description:
          'Sent to every signed-in socket of each participant whenever the call starts, someone joins, moves to another device or leaves, and in answer to group-call:sync. A socket that holds no participation and finds its own user among the participants without resumable is another device of that user: it may move the participation here with group-call:join or end it with group-call:leave and force. group-call:left and group-call:ended also reach every socket of the user',
      }),
    'group-call:ended': z.object({ callId: callIdSchema, reason: endReasonSchema, endedAt: z.string() }),
    'group-call:left': z.object({ callId: callIdSchema, reason: leftReasonSchema }),
    'group-call:transferred': callIdPayloadSchema,
    'group-call:ring-ended': callIdPayloadSchema,
    'group-call:signal': relayedSignalSchema,
    'group-call:keys': z.object({ callId: callIdSchema, epoch: epochSchema, from: z.string(), envelope: keyEnvelopeSchema }),
    'group-call:ice-servers-result': z.object({ callId: callIdSchema, iceServers: z.array(iceServerSchema), expiresAt: z.string(), degrade: degradeSchema }),
    'group-call:candidates-result': z.object({
      callId: callIdSchema,
      userIds: z.array(z.string()).openapi({ description: 'Contatos com conversa particular que podem ser convidados agora; quem não pode não aparece' }),
    }),
    'group-call:invite-update': z.object({
      callId: callIdSchema.openapi({ description: 'Id da chamada em grupo; num convite feito a partir de uma chamada 1:1 é o id da chamada em grupo que ainda vai substituí-la' }),
      inviteeId: z.string(),
      outcome: z.enum(['ringing', 'accepted', 'declined', 'expired']),
    }),
    'group-call:upgraded': z.object({ fromCallId: callIdSchema, callId: callIdSchema }),
    'group-call:availability': z.object({
      available: z.boolean().openapi({
        description:
          'true quando uma chamada em grupo nova pode começar agora. Resposta a group-call:availability e enviado de novo a todos os sockets autenticados quando muda. false com as chamadas em grupo desligadas',
      }),
    }),
    'group-call:room-status': z.object({
      roomId: z.string(),
      call: roomCallSchema.nullable().openapi({
        description:
          'A chamada ao vivo da sala, ou null quando a sala não tem chamada. Enviado a todos os membros da sala quando uma chamada da sala começa, quando muda quem está nela e quando termina; nunca para chamadas particulares e nunca com as chamadas em grupo desligadas',
      }),
    }),
    'group-call:room-calls-result': z.object({
      calls: z
        .array(roomCallSchema.extend({ roomId: z.string() }))
        .openapi({ description: 'Chamadas ao vivo das salas de quem pediu; vazio quando não há nenhuma ou com as chamadas em grupo desligadas' }),
    }),
  },
);

export function registerGroupCallSocketHandlers(socket: AppSocket, deps: GroupCallSocketDeps): void {
  const { groupCallService } = deps;
  const handle = createSequentialHandler(socket);

  socket.on('disconnect', () => {
    runSocketHandler(socket, 'disconnect', () => {
      const userId = socket.data.userId;
      return userId ? groupCallService.onSocketDisconnected(socket.id, userId) : undefined;
    });
  });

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
    handle('group-call:leave', (actor) => {
      const input = leavePayloadSchema.parse(payload);
      return groupCallService.leave(actor, input.callId, input.force === true);
    });
  });

  socket.on('group-call:unload', (payload) => {
    handle('group-call:unload', (actor) => groupCallService.unload(actor, callIdPayloadSchema.parse(payload).callId));
  });

  socket.on('group-call:heartbeat', (payload) => {
    handle(
      'group-call:heartbeat',
      (actor) => {
        const { callId, device, relayed, media } = heartbeatPayloadSchema.parse(payload);
        return groupCallService.heartbeat(actor, { callId, device, ...(relayed === undefined ? {} : { relayed }), ...(media ? { media: { ...media, screen: media.screen === true } } : {}) });
      },
      { barrier: !groupCallService.holdsCall(socket.id) },
    );
  });

  socket.on('group-call:sync', (payload) => {
    handle('group-call:sync', (actor) => {
      const device = syncPayloadSchema.parse(payload)?.device;
      return groupCallService.sync(actor, device ? { device } : {});
    });
  });

  socket.on('group-call:signal', (payload) => {
    handle('group-call:signal', (actor) => groupCallService.signal(actor, signalPayloadSchema.parse(payload)), { lane: 'signal' });
  });

  socket.on('group-call:keys', (payload) => {
    handle('group-call:keys', (actor) => groupCallService.keys(actor, keysPayloadSchema.parse(payload)));
  });

  socket.on('group-call:topology-ready', (payload) => {
    handle('group-call:topology-ready', (actor) => groupCallService.topologyReady(actor, topologyReadyPayloadSchema.parse(payload)));
  });

  socket.on('group-call:invite', (payload) => {
    handle(
      'group-call:invite',
      (actor) => {
        const { callId, inviteeId, envelope, device } = invitePayloadSchema.parse(payload);
        return groupCallService.invite(actor, { callId, inviteeId, envelope, device });
      },
      { clientTempId: readClientTempId(payload) },
    );
  });

  socket.on('group-call:candidates', (payload) => {
    handle('group-call:candidates', async (actor) => {
      const callId = callIdPayloadSchema.parse(payload).callId;
      socket.emit('group-call:candidates-result', { callId, userIds: await groupCallService.candidates(actor, callId) });
    });
  });

  socket.on('group-call:availability', () => {
    handle('group-call:availability', async () => {
      socket.emit('group-call:availability', { available: await groupCallService.availability() });
    });
  });

  socket.on('group-call:room-calls', () => {
    handle(
      'group-call:room-calls',
      async (actor) => {
        socket.emit('group-call:room-calls-result', { calls: await groupCallService.roomCalls(actor.userId) });
      },
      { barrier: false },
    );
  });

  socket.on('group-call:ice-servers', (payload) => {
    handle(
      'group-call:ice-servers',
      async (actor) => {
        const result = await groupCallService.iceServers(actor, callIdPayloadSchema.parse(payload).callId);
        socket.emit('group-call:ice-servers-result', result);
      },
      { barrier: false },
    );
  });
}
