import type { Request, Response } from 'express';
import { z } from 'zod';
import '../../docs/zod-extend.js';
import { AppError, errorPayload } from '../../lib/app-error.js';
import type { ErrorCode } from '../../lib/error-catalog.js';
import { callIdSchema, deviceSchema } from '../calls/index.js';
import { MAX_LAYER_UPDATES_PER_REQUEST, MAX_PULLS_PER_REQUEST, MAX_SDP_LENGTH, type GroupCallMediaRoutes, type SfuActor } from './group-call.types.js';
import { SFU_MAX_TRACKS_PER_REQUEST } from './sfu-client.js';

const MAX_PUBLISHED_TRACKS = 4;

const sessionDescriptionSchema = z
  .object({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1).max(MAX_SDP_LENGTH) })
  .strict()
  .openapi('SfuSessionDescription', { description: 'Oferta ou resposta SDP; só VP8 e Opus, sem ssrc-audio-level' });
const midSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).openapi({ description: 'mid do transceptor no SDP', example: '0' });
const trackKindSchema = z.enum(['audio', 'camera', 'screen', 'screenAudio']).openapi({
  description: 'screenAudio is the Opus audio of a screen share: published only together with screen or while this participant publishes screen, and closed with it',
});
const layerSchema = z.enum(['high', 'low']).openapi({ description: 'Camada da câmera: high (720p até 4 pessoas, 360p de 5 a 8) ou low (360p ou 180p)' });
const userIdSchema = z.string().min(1).max(64);

export const sfuSessionRequestSchema = z
  .object({
    device: deviceSchema,
    restart: z
      .literal(true)
      .optional()
      .openapi({ description: 'Fecha a sessão atual (e as faixas dela) e abre outra; use depois de uma falha da conexão WebRTC ou ao recarregar a aba. Um novo restart antes de 3 s responde 429 (rateLimit.api)' }),
  })
  .strict()
  .openapi('SfuSessionRequest');

export const sfuPublishRequestSchema = z
  .object({
    device: deviceSchema,
    sessionDescription: sessionDescriptionSchema,
    tracks: z.array(z.object({ mid: midSchema, kind: trackKindSchema }).strict()).min(1).max(MAX_PUBLISHED_TRACKS),
  })
  .strict()
  .openapi('SfuPublishRequest');

export const sfuPullRequestSchema = z
  .object({
    device: deviceSchema,
    tracks: z
      .array(z.object({ userId: userIdSchema, kind: trackKindSchema, layer: layerSchema.optional() }).strict())
      .min(1)
      .max(MAX_PULLS_PER_REQUEST),
  })
  .strict()
  .openapi('SfuPullRequest');

export const sfuRenegotiateRequestSchema = z.object({ device: deviceSchema, sessionDescription: sessionDescriptionSchema }).strict().openapi('SfuRenegotiateRequest');

export const sfuCloseRequestSchema = z
  .object({ device: deviceSchema, mids: z.array(midSchema).min(1).max(SFU_MAX_TRACKS_PER_REQUEST), sessionDescription: sessionDescriptionSchema.optional() })
  .strict()
  .openapi('SfuCloseRequest');

export const sfuLayersRequestSchema = z
  .object({ device: deviceSchema, tracks: z.array(z.object({ mid: midSchema, layer: layerSchema }).strict()).min(1).max(MAX_LAYER_UPDATES_PER_REQUEST) })
  .strict()
  .openapi('SfuLayersRequest');

const negotiationShape = {
  sessionDescription: sessionDescriptionSchema.optional(),
  requiresImmediateRenegotiation: z.boolean(),
};

export const sfuSessionResponseSchema = z.object({ sessionId: z.string() }).openapi('SfuSessionResponse');
export const sfuPublishResponseSchema = z
  .object({ ...negotiationShape, tracks: z.array(z.object({ mid: midSchema, kind: trackKindSchema, ok: z.boolean() })) })
  .openapi('SfuPublishResponse');
export const sfuPullResponseSchema = z
  .object({ ...negotiationShape, tracks: z.array(z.object({ userId: z.string(), kind: trackKindSchema, mid: z.string().nullable() })) })
  .openapi('SfuPullResponse');
export const sfuCloseResponseSchema = z.object(negotiationShape).openapi('SfuCloseResponse');
export const sfuCallParamsSchema = z.object({ callId: callIdSchema });

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  'validation.invalidPayload': 400,
  'groupCall.invalidSdp': 400,
  'groupCall.notParticipant': 403,
  'groupCall.notAllowed': 403,
  'groupCall.notFound': 404,
  'groupCall.invalidState': 409,
  'groupCall.leaseUnavailable': 409,
  'groupCall.screenBusy': 409,
  'groupCall.sfuFailed': 502,
  'rateLimit.api': 429,
  'groupCall.disabled': 503,
};

function sfuHandler<S extends z.ZodType<{ device: string }>>(schema: S, run: (actor: SfuActor, body: z.output<S>) => Promise<object | void>) {
  return async (req: Request, res: Response): Promise<void> => {
    const callId = callIdSchema.safeParse(req.params.callId);
    const body = schema.safeParse(req.body);
    const userId = req.authenticatedUser?.id;
    const authSessionId = req.authenticatedSessionId;
    if (!callId.success || !body.success || !userId || !authSessionId) {
      res.status(400).json(errorPayload('validation.invalidPayload'));
      return;
    }
    try {
      const result = await run({ userId, authSessionId, callId: callId.data, device: body.data.device }, body.data);
      if (result === undefined) {
        res.status(204).end();
        return;
      }
      res.status(200).set('Cache-Control', 'no-store').json(result);
    } catch (err) {
      const status = err instanceof AppError ? STATUS_BY_CODE[err.code] : undefined;
      if (err instanceof AppError && status !== undefined) {
        res.status(status).json(err.toPayload());
        return;
      }
      throw err;
    }
  };
}

export function createGroupCallController(media: GroupCallMediaRoutes) {
  return {
    openSession: sfuHandler(sfuSessionRequestSchema, (actor, body) => (body.restart ? media.openSession(actor, { restart: true }) : media.openSession(actor))),
    publish: sfuHandler(sfuPublishRequestSchema, (actor, body) => media.publish(actor, { sessionDescription: body.sessionDescription, tracks: body.tracks })),
    pull: sfuHandler(sfuPullRequestSchema, (actor, body) => media.pull(actor, { tracks: body.tracks.map(({ userId, kind, layer }) => ({ userId, kind, ...(layer ? { layer } : {}) })) })),
    renegotiate: sfuHandler(sfuRenegotiateRequestSchema, (actor, body) => media.renegotiate(actor, { sessionDescription: body.sessionDescription })),
    close: sfuHandler(sfuCloseRequestSchema, (actor, body) =>
      media.close(actor, { mids: body.mids, ...(body.sessionDescription ? { sessionDescription: body.sessionDescription } : {}) }),
    ),
    setLayers: sfuHandler(sfuLayersRequestSchema, (actor, body) => media.setLayers(actor, { tracks: body.tracks })),
  };
}
