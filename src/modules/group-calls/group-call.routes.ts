import { Router } from 'express';
import type { z } from 'zod';
import { errorResponseSchema } from '../../docs/common-schemas.js';
import { registry } from '../../docs/registry.js';
import { asyncHandler } from '../../middleware/async-handler.js';
import { createRequireAuth } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import type { UserService } from '../users/index.js';
import {
  createGroupCallController,
  sfuCallParamsSchema,
  sfuCloseRequestSchema,
  sfuCloseResponseSchema,
  sfuLayersRequestSchema,
  sfuPublishRequestSchema,
  sfuPublishResponseSchema,
  sfuPullRequestSchema,
  sfuPullResponseSchema,
  sfuRenegotiateRequestSchema,
  sfuSessionRequestSchema,
  sfuSessionResponseSchema,
} from './group-call.controller.js';
import type { GroupCallMediaRoutes } from './group-call.types.js';

function errorResponse(description: string) {
  return { description, content: { 'application/json': { schema: errorResponseSchema } } };
}

const sfuErrorResponses = {
  400: errorResponse('Dados inválidos ou SDP recusado (só VP8 e Opus, sem ssrc-audio-level, câmera com simulcast h e l)'),
  401: errorResponse('Autenticação necessária, sessão inválida ou requisição sem assinatura'),
  403: errorResponse('Quem chama não participa desta chamada com este aparelho e esta sessão, ou a ação não é permitida'),
  404: errorResponse('Faixa não encontrada nesta chamada'),
  409: errorResponse('Chamada fora do SFU, sem cobertura de mídia ou tela já compartilhada'),
  429: errorResponse('Muitas requisições em pouco tempo, ou um restart da sessão SFU menos de 3 s depois do anterior'),
  502: errorResponse('O servidor de mídia falhou'),
  503: errorResponse('Chamadas em grupo desativadas'),
};

function registerSfuPath(operation: string, summary: string, body: z.ZodType, success: Record<number, unknown>): void {
  registry.registerPath({
    method: 'post',
    path: `/api/group-calls/{callId}/sfu/${operation}`,
    tags: ['Group calls'],
    summary,
    security: [{ sessionAuth: [] }],
    request: {
      params: sfuCallParamsSchema,
      body: { content: { 'application/json': { schema: body } } },
    },
    responses: { ...success, ...sfuErrorResponses },
  });
}

function json(description: string, schema: z.ZodType) {
  return { 200: { description, content: { 'application/json': { schema } } } };
}

registerSfuPath('session', 'Abre (ou devolve) a sessão SFU deste participante; com restart, fecha a atual e abre outra. Exige cobertura de mídia', sfuSessionRequestSchema, json('Sessão SFU', sfuSessionResponseSchema));
registerSfuPath(
  'publish',
  'Publishes up to 4 tracks (audio, camera with h/l simulcast, screen without simulcast, screenAudio only with screen); the server generates the track names. Only one participant shares the screen at a time: screen answers 409 groupCall.screenBusy while another participant shares, and screenAudio without an open screen answers 409 groupCall.invalidState',
  sfuPublishRequestSchema,
  json('Resposta SDP e resultado de cada faixa', sfuPublishResponseSchema),
);
registerSfuPath(
  'pull',
  'Receives up to 16 tracks of other participants in the same call, within the media coverage (audio and screenAudio count as audio, camera and screen as video); camera on the low layer from 60% of the quota',
  sfuPullRequestSchema,
  json('Oferta SDP do SFU e o mid de cada faixa (null quando falhou)', sfuPullResponseSchema),
);
registerSfuPath('renegotiate', 'Envia a resposta SDP a uma oferta do SFU', sfuRenegotiateRequestSchema, { 204: { description: 'Resposta repassada ao SFU' } });
registerSfuPath('close', 'Closes own tracks by mid, with an optional SDP offer; closing screen also closes the screenAudio published with it', sfuCloseRequestSchema, json('Resposta SDP quando houve oferta', sfuCloseResponseSchema));
registerSfuPath('layers', 'Troca a camada das câmeras recebidas (baixa a partir de 60% da cota)', sfuLayersRequestSchema, { 204: { description: 'Camadas atualizadas' } });

export function createGroupCallRouter(userService: UserService, media: GroupCallMediaRoutes): Router {
  const router = Router();
  const controller = createGroupCallController(media);
  const requireAuth = createRequireAuth(userService);
  const limiter = createRateLimiter({ limit: 120, code: 'rateLimit.api', perUser: true });

  router.post('/:callId/sfu/session', requireAuth, limiter, asyncHandler(controller.openSession));
  router.post('/:callId/sfu/publish', requireAuth, limiter, asyncHandler(controller.publish));
  router.post('/:callId/sfu/pull', requireAuth, limiter, asyncHandler(controller.pull));
  router.post('/:callId/sfu/renegotiate', requireAuth, limiter, asyncHandler(controller.renegotiate));
  router.post('/:callId/sfu/close', requireAuth, limiter, asyncHandler(controller.close));
  router.post('/:callId/sfu/layers', requireAuth, limiter, asyncHandler(controller.setLayers));

  return router;
}
