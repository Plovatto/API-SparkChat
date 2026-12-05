import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { KeyedSerialQueue } from '../../lib/keyed-serial-queue.js';
import type { FetchLike } from '../calls/turn-credentials.js';
import type { SessionDescription } from './group-call.types.js';

const CLOUDFLARE_SFU_BASE_URL = 'https://rtc.live.cloudflare.com/v1/apps';
const REQUEST_TIMEOUT_MS = 5000;
export const MAINTENANCE_REQUEST_TIMEOUT_MS = 15000;

export const SFU_MAX_TRACKS_PER_REQUEST = 64;

const SESSION_GONE_STATUSES = new Set([404, 410]);

export class SfuHttpError extends Error {
  constructor(readonly status: number) {
    super(`SFU request failed with status ${status}`);
    this.name = 'SfuHttpError';
  }
}

export function isSessionGone(error: unknown): boolean {
  return error instanceof SfuHttpError && SESSION_GONE_STATUSES.has(error.status);
}

export interface SfuTrackResult {
  mid: string;
  trackName?: string;
  errorCode?: string;
}

export interface SfuTracksResponse {
  sessionDescription?: SessionDescription;
  requiresImmediateRenegotiation: boolean;
  tracks: SfuTrackResult[];
}

const sessionDescriptionSchema = z.object({ type: z.enum(['offer', 'answer']), sdp: z.string() });

const trackResultSchema = z
  .object({ mid: z.string().optional(), trackName: z.string().optional(), errorCode: z.string().optional() })
  .refine((track) => Boolean(track.mid) || Boolean(track.errorCode), 'SFU track result without mid')
  .transform(
    ({ mid = '', trackName, errorCode }): SfuTrackResult => ({
      mid,
      ...(trackName ? { trackName } : {}),
      ...(errorCode ? { errorCode } : {}),
    }),
  );

const errorResponseSchema = z.object({ errorCode: z.string().optional() });

const failureDetailSchema = z.object({ errorCode: z.string().max(200).optional(), errorDescription: z.string().max(500).optional() });

async function failureDetail(response: Response): Promise<z.output<typeof failureDetailSchema>> {
  try {
    const parsed = failureDetailSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

const newSessionResponseSchema = z.object({ sessionId: z.string().min(1) });

const tracksResponseSchema = z
  .object({
    sessionDescription: sessionDescriptionSchema.optional(),
    requiresImmediateRenegotiation: z.boolean().default(false),
    tracks: z.array(trackResultSchema),
  })
  .transform(
    ({ sessionDescription, ...response }): SfuTracksResponse => ({
      ...response,
      ...(sessionDescription ? { sessionDescription } : {}),
    }),
  );

const trackLocationSchema = z.enum(['local', 'remote']);

const sessionTrackSchema = z
  .union([
    z.object({ mid: z.string().min(1), status: z.enum(['active', 'initializing']), location: trackLocationSchema }),
    z.object({ mid: z.string().optional(), status: z.literal('inactive'), location: trackLocationSchema.optional() }),
  ])
  .transform(({ mid = '', status, location }): SfuSessionTrack => ({ mid, status, ...(location ? { location } : {}) }));

const sessionStateResponseSchema = z.object({ tracks: z.array(sessionTrackSchema) });

export interface SfuSessionTrack {
  mid: string;
  status: 'active' | 'inactive' | 'initializing';
  location?: 'local' | 'remote';
}

export interface SfuRidUpdate {
  mid: string;
  sessionId: string;
  trackName: string;
  preferredRid: string;
}

export interface SfuProvider {
  newSession(): Promise<string>;
  addLocalTracks(sessionId: string, offer: SessionDescription, tracks: { mid: string; trackName: string }[]): Promise<SfuTracksResponse>;
  addRemoteTracks(
    sessionId: string,
    tracks: { sessionId: string; trackName: string; preferredRid?: string }[],
  ): Promise<SfuTracksResponse>;
  renegotiate(sessionId: string, answer: SessionDescription): Promise<void>;
  updateRids(sessionId: string, tracks: SfuRidUpdate[]): Promise<SfuTrackResult[]>;
  closeTracks(sessionId: string, mids: string[], offer?: SessionDescription): Promise<SfuTracksResponse>;
  getSession(sessionId: string): Promise<SfuSessionTrack[]>;
}

export interface CloudflareSfuOptions {
  appId: string;
  appSecret: string;
  fetchImpl?: FetchLike;
}

function toSessionDescription({ type, sdp }: SessionDescription): SessionDescription {
  return { type, sdp };
}

function simulcast(preferredRid: string) {
  return { simulcast: { preferredRid } };
}

function withinRequestLimit<T>(tracks: T[]): T[] {
  if (tracks.length > SFU_MAX_TRACKS_PER_REQUEST) {
    throw new Error('SFU request exceeds the tracks allowed in one request');
  }
  return tracks;
}

export function createCloudflareSfuProvider({ appId, appSecret, fetchImpl = fetch }: CloudflareSfuOptions): SfuProvider {
  const sessionsUrl = `${CLOUDFLARE_SFU_BASE_URL}/${encodeURIComponent(appId)}/sessions`;
  const authorization = { Authorization: `Bearer ${appSecret}` };
  const queue = new KeyedSerialQueue();

  async function request<S extends z.ZodType>(method: 'GET' | 'POST' | 'PUT', path: string, schema: S, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<z.output<S>> {
    const response = await fetchImpl(`${sessionsUrl}${path}`, {
      method,
      headers: body === undefined ? authorization : { ...authorization, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      logger.warn({ status: response.status, method, ...(await failureDetail(response)) }, 'SFU request failed');
      throw new SfuHttpError(response.status);
    }
    const payload: unknown = await response.json();
    const { errorCode } = errorResponseSchema.parse(payload);
    if (errorCode) {
      logger.warn({ errorCode }, 'SFU request rejected');
      throw new Error(`SFU request rejected with ${errorCode}`);
    }
    return schema.parse(payload);
  }

  const sessionPath = (sessionId: string) => `/${encodeURIComponent(sessionId)}`;

  return {
    async newSession() {
      return (await request('POST', '/new', newSessionResponseSchema)).sessionId;
    },

    async addLocalTracks(sessionId, offer, tracks) {
      const body = {
        sessionDescription: toSessionDescription(offer),
        tracks: withinRequestLimit(tracks).map(({ mid, trackName }) => ({ location: 'local', mid, trackName })),
      };
      return queue.run(sessionId, () => request('POST', `${sessionPath(sessionId)}/tracks/new`, tracksResponseSchema, body));
    },

    async addRemoteTracks(sessionId, tracks) {
      const body = {
        tracks: withinRequestLimit(tracks).map(({ sessionId: publisher, trackName, preferredRid }) => ({
          location: 'remote',
          sessionId: publisher,
          trackName,
          ...(preferredRid ? simulcast(preferredRid) : {}),
        })),
      };
      return queue.run(sessionId, () => request('POST', `${sessionPath(sessionId)}/tracks/new`, tracksResponseSchema, body));
    },

    async renegotiate(sessionId, answer) {
      const body = { sessionDescription: toSessionDescription(answer) };
      await queue.run(sessionId, () => request('PUT', `${sessionPath(sessionId)}/renegotiate`, errorResponseSchema, body));
    },

    async updateRids(sessionId, tracks) {
      const body = {
        tracks: withinRequestLimit(tracks).map(({ mid, sessionId: publisher, trackName, preferredRid }) => ({
          location: 'remote',
          mid,
          sessionId: publisher,
          trackName,
          ...simulcast(preferredRid),
        })),
      };
      const response = await queue.run(sessionId, () =>
        request('PUT', `${sessionPath(sessionId)}/tracks/update`, tracksResponseSchema, body),
      );
      return response.tracks;
    },

    async closeTracks(sessionId, requested, offer) {
      const mids = [...requested];
      if (offer && (mids.length === 0 || mids.length > SFU_MAX_TRACKS_PER_REQUEST)) {
        throw new Error('SFU close with an offer needs between 1 and the tracks allowed in one request');
      }
      return queue.run(sessionId, async () => {
        let merged: SfuTracksResponse = { requiresImmediateRenegotiation: false, tracks: [] };
        for (let start = 0; start < mids.length; start += SFU_MAX_TRACKS_PER_REQUEST) {
          const response = await request(
            'PUT',
            `${sessionPath(sessionId)}/tracks/close`,
            tracksResponseSchema,
            {
              tracks: mids.slice(start, start + SFU_MAX_TRACKS_PER_REQUEST).map((mid) => ({ mid })),
              force: !offer,
              ...(offer ? { sessionDescription: toSessionDescription(offer) } : {}),
            },
            offer ? REQUEST_TIMEOUT_MS : MAINTENANCE_REQUEST_TIMEOUT_MS,
          );
          merged = {
            ...merged,
            ...response,
            requiresImmediateRenegotiation: merged.requiresImmediateRenegotiation || response.requiresImmediateRenegotiation,
            tracks: [...merged.tracks, ...response.tracks],
          };
        }
        return merged;
      });
    },

    async getSession(sessionId) {
      return (await queue.run(sessionId, () => request('GET', sessionPath(sessionId), sessionStateResponseSchema, undefined, MAINTENANCE_REQUEST_TIMEOUT_MS))).tracks;
    },
  };
}
