import { randomBytes, randomUUID } from 'node:crypto';
import { logger } from '../../config/logger.js';
import { AppError } from '../../lib/app-error.js';
import { KeyedSerialQueue } from '../../lib/keyed-serial-queue.js';
import type { CallBudget } from '../calls/index.js';
import type { QuotaLevel } from '../realtime-quota/index.js';
import { leaseOf, type GroupCallRepository } from './group-call.repository.js';
import {
  CAMERA_RIDS,
  MAX_LAYER_UPDATES_PER_REQUEST,
  MAX_PULLS_PER_REQUEST,
  type GroupCallMediaControl,
  type GroupCallMediaRoutes,
  type GroupCallRecord,
  type GroupParticipantRecord,
  type GroupTopology,
  type LeaseGrantResult,
  type LeaseHolder,
  type NewSfuTrack,
  type ParticipantLease,
  type SessionDescription,
  type SfuActor,
  type SfuNegotiation,
  type SfuPublishTrack,
  type SfuPullRequest,
  type SfuSessionRecord,
  type SfuTrackKind,
  type SfuTrackRecord,
  type SimulcastLayer,
} from './group-call.types.js';
import { SFU_MAX_TRACKS_PER_REQUEST, type SfuProvider, type SfuTrackResult, type SfuTracksResponse } from './sfu-client.js';
import { coverageFor, planLease, videoAllowed, type AdmissionPurpose, type LeaseCoverage, type SfuLeases } from './sfu-lease.js';
import { assertAnswer, assertOffer, assertPublishOffer } from './sfu-sdp.js';

const SFU_TOPOLOGIES = new Set<GroupTopology>(['sfu', 'to-direct']);
const VIDEO_KINDS = new Set<SfuTrackKind>(['camera', 'screen']);

interface SfuContext {
  call: GroupCallRecord;
  participant: GroupParticipantRecord;
}

interface Matched<T> {
  item: T;
  result: SfuTrackResult | undefined;
}

function resultFor(results: SfuTrackResult[], trackName: string, index: number): SfuTrackResult | undefined {
  const named = results.find((result) => result.trackName === trackName);
  if (named) {
    return named;
  }
  const positional = results[index];
  return positional?.trackName === undefined ? positional : undefined;
}

function succeeded(result: SfuTrackResult | undefined): result is SfuTrackResult {
  return result !== undefined && !result.errorCode && result.mid !== '';
}

function unmatchedMids(results: SfuTrackResult[], accepted: SfuTrackResult[]): string[] {
  return results.filter((result) => succeeded(result) && !accepted.includes(result)).map((result) => result.mid);
}

function negotiation(response: SfuTracksResponse): SfuNegotiation {
  return {
    ...(response.sessionDescription ? { sessionDescription: response.sessionDescription } : {}),
    requiresImmediateRenegotiation: response.requiresImmediateRenegotiation,
  };
}

function cameraRid(level: QuotaLevel, layer: SimulcastLayer | undefined): string {
  return CAMERA_RIDS[level === 'normal' ? (layer ?? 'high') : 'low'];
}

function videoCount(kinds: SfuTrackKind[]): LeaseCoverage {
  const video = kinds.filter((kind) => VIDEO_KINDS.has(kind)).length;
  return { audio: kinds.length - video, video };
}

function invalidPayload(): AppError {
  return AppError.of('validation.invalidPayload');
}

export class GroupCallMedia implements GroupCallMediaControl, GroupCallMediaRoutes {
  private readonly queue = new KeyedSerialQueue();
  private readonly now: () => number;

  constructor(
    private readonly repository: GroupCallRepository,
    private readonly sfu: SfuProvider,
    private readonly leases: SfuLeases,
    private readonly budget: CallBudget,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  openSession(actor: SfuActor, input: { restart?: boolean } = {}): Promise<{ sessionId: string }> {
    return this.authorised(actor, true, async ({ call, participant }) => {
      const open = await this.repository.openSessionFor(participant.id);
      if (open && !input.restart) {
        return { sessionId: open.id };
      }
      if (open) {
        await this.closeSession(open);
      }
      const sessionId = await this.provider(() => this.sfu.newSession());
      await this.repository.insertSession({ id: sessionId, callId: call.id, participantId: participant.id, userId: participant.userId, createdAt: this.now() });
      return { sessionId };
    });
  }

  publish(
    actor: SfuActor,
    input: { sessionDescription: SessionDescription; tracks: SfuPublishTrack[] },
  ): Promise<SfuNegotiation & { tracks: (SfuPublishTrack & { ok: boolean })[] }> {
    return this.authorised(actor, true, async ({ call, participant }) => {
      if (input.tracks.length === 0) {
        throw invalidPayload();
      }
      assertPublishOffer(input.sessionDescription, input.tracks);
      const session = await this.requireSession(participant);
      const open = await this.repository.openTracks(session.id);
      const kinds = input.tracks.map((track) => track.kind);
      const kindTaken = (kind: SfuTrackKind) => open.some((track) => track.direction === 'publish' && track.kind === kind);
      if (new Set(kinds).size !== kinds.length || kinds.some(kindTaken) || input.tracks.some((track) => open.some((existing) => existing.mid === track.mid))) {
        throw AppError.of('groupCall.invalidState');
      }
      if (kinds.some((kind) => VIDEO_KINDS.has(kind)) && !videoAllowed((await this.budget.snapshot()).level)) {
        throw AppError.of('groupCall.notAllowed');
      }
      if (!kinds.includes('screen')) {
        return this.addPublished(session, input);
      }
      return this.queue.run(`screen:${call.id}`, async () => {
        if ((await this.repository.openScreenOwner(call.id)) !== null) {
          throw AppError.of('groupCall.screenBusy');
        }
        return this.addPublished(session, input);
      });
    });
  }

  pull(
    actor: SfuActor,
    input: { tracks: SfuPullRequest[] },
  ): Promise<SfuNegotiation & { tracks: { userId: string; kind: SfuTrackKind; mid: string | null }[] }> {
    return this.authorised(actor, true, async ({ call, participant }) => {
      if (input.tracks.length === 0 || input.tracks.length > MAX_PULLS_PER_REQUEST) {
        throw invalidPayload();
      }
      const session = await this.requireSession(participant);
      const { level } = await this.budget.snapshot();
      const open = await this.repository.openTracks(session.id);
      const pulls: { item: SfuPullRequest; source: { track: SfuTrackRecord; sessionId: string }; rid: string | null }[] = [];
      for (const item of input.tracks) {
        if (item.userId === participant.userId) {
          throw AppError.of('groupCall.notAllowed');
        }
        if (VIDEO_KINDS.has(item.kind) && !videoAllowed(level)) {
          throw AppError.of('groupCall.notAllowed');
        }
        const source = await this.repository.findOpenPublished(call.id, item.userId, item.kind);
        if (!source) {
          throw AppError.of('groupCall.notFound');
        }
        const sourceId = source.track.id;
        if (pulls.some((pull) => pull.source.track.id === sourceId) || open.some((track) => track.direction === 'pull' && track.sourceTrackId === sourceId)) {
          throw AppError.of('groupCall.invalidState');
        }
        pulls.push({ item, source, rid: item.kind === 'camera' ? cameraRid(level, item.layer) : null });
      }
      this.requireCoverage(participant, await this.repository.openPullCounts(participant.id), videoCount(pulls.map((pull) => pull.item.kind)));
      const response = await this.provider(() =>
        this.sfu.addRemoteTracks(
          session.id,
          pulls.map(({ source, rid }) => ({ sessionId: source.sessionId, trackName: source.track.trackName, ...(rid ? { preferredRid: rid } : {}) })),
        ),
      );
      const matched: Matched<(typeof pulls)[number]>[] = pulls.map((pull, index) => ({ item: pull, result: resultFor(response.tracks, pull.source.track.trackName, index) }));
      const accepted = matched.filter((entry): entry is { item: (typeof pulls)[number]; result: SfuTrackResult } => succeeded(entry.result));
      const createdAt = this.now();
      const rows: NewSfuTrack[] = accepted.map(({ item, result }) => ({
        id: randomUUID(),
        sessionId: session.id,
        callId: call.id,
        direction: 'pull',
        kind: item.item.kind,
        mid: result.mid,
        trackName: item.source.track.trackName,
        sourceTrackId: item.source.track.id,
        rid: item.rid,
        createdAt,
      }));
      await this.persistTracks(session.id, rows, unmatchedMids(response.tracks, accepted.map((entry) => entry.result)));
      return {
        ...negotiation(response),
        tracks: matched.map(({ item, result }) => ({ userId: item.item.userId, kind: item.item.kind, mid: succeeded(result) ? result.mid : null })),
      };
    });
  }

  renegotiate(actor: SfuActor, input: { sessionDescription: SessionDescription }): Promise<void> {
    return this.authorised(actor, false, async ({ participant }) => {
      assertAnswer(input.sessionDescription);
      const session = await this.requireSession(participant);
      await this.provider(() => this.sfu.renegotiate(session.id, input.sessionDescription));
    });
  }

  close(actor: SfuActor, input: { mids: string[]; sessionDescription?: SessionDescription }): Promise<SfuNegotiation> {
    return this.authorised(actor, false, async ({ participant }) => {
      const mids = [...input.mids];
      if (mids.length === 0 || mids.length > SFU_MAX_TRACKS_PER_REQUEST || new Set(mids).size !== mids.length) {
        throw invalidPayload();
      }
      if (input.sessionDescription) {
        assertOffer(input.sessionDescription);
      }
      const offer = input.sessionDescription;
      const session = await this.requireSession(participant);
      const open = await this.repository.openTracks(session.id);
      const tracks = mids.map((mid) => open.find((track) => track.mid === mid));
      if (tracks.some((track) => track === undefined)) {
        throw AppError.of('groupCall.notFound');
      }
      const owned = tracks.filter((track): track is SfuTrackRecord => track !== undefined);
      await this.repository.markCloseRequested(
        owned.map((track) => track.id),
        this.now(),
      );
      const response = await this.provider(() => this.sfu.closeTracks(session.id, mids, offer));
      await this.markResults(owned, response.tracks);
      return negotiation(response);
    });
  }

  setLayers(actor: SfuActor, input: { tracks: { mid: string; layer: SimulcastLayer }[] }): Promise<void> {
    return this.authorised(actor, true, async ({ participant }) => {
      const mids = input.tracks.map((track) => track.mid);
      if (mids.length === 0 || mids.length > MAX_LAYER_UPDATES_PER_REQUEST || new Set(mids).size !== mids.length) {
        throw invalidPayload();
      }
      const session = await this.requireSession(participant);
      const { level } = await this.budget.snapshot();
      const pulls = await this.repository.openPullsWithSource(session.id);
      const updates = input.tracks.map(({ mid, layer }) => {
        const pull = pulls.find(({ track }) => track.mid === mid && track.kind === 'camera' && track.closeRequestedAt === null);
        if (!pull) {
          throw AppError.of('groupCall.notFound');
        }
        return { pull, rid: cameraRid(level, layer) };
      });
      const results = await this.provider(() =>
        this.sfu.updateRids(
          session.id,
          updates.map(({ pull, rid }) => ({ mid: pull.track.mid, sessionId: pull.publisherSessionId, trackName: pull.publisherTrackName, preferredRid: rid })),
        ),
      );
      for (const rid of new Set(updates.map((update) => update.rid))) {
        const changed = updates.filter((update) => update.rid === rid && succeeded(results.find((result) => result.mid === update.pull.track.mid)));
        await this.repository.setRid(
          changed.map((update) => update.pull.track.id),
          rid,
        );
      }
    });
  }

  async grantLeases(_callId: string, holders: LeaseHolder[], activeCount: number, purpose: AdmissionPurpose): Promise<LeaseGrantResult> {
    const { level } = await this.budget.snapshot();
    const coverage = coverageFor(activeCount, level);
    const leases = new Map<string, ParticipantLease>();
    let granted = true;
    for (const holder of holders) {
      const plan = planLease(holder.lease, coverage, purpose, this.now());
      if (!plan) {
        continue;
      }
      if (plan.lease.window.coverage.audio + plan.lease.window.coverage.video === 0) {
        granted = false;
        continue;
      }
      if (await this.leases.grant({ userId: holder.userId, ...plan.request })) {
        leases.set(holder.participantId, plan.lease);
      } else {
        granted = false;
      }
    }
    return { granted, leases };
  }

  async topUp(callId: string): Promise<void> {
    const participants = await this.repository.activeParticipants(callId);
    const { level } = await this.budget.snapshot();
    const coverage = coverageFor(participants.length, level);
    for (const participant of participants) {
      const current = leaseOf(participant);
      if (!current || current.expiresAtMs <= this.now()) {
        continue;
      }
      const plan = planLease(current, coverage, 'join', this.now());
      if (plan && (await this.leases.grant({ userId: participant.userId, ...plan.request }))) {
        await this.repository.setLease(participant.id, plan.lease);
      }
    }
  }

  async closeParticipant(participant: GroupParticipantRecord, options: { tail: boolean }): Promise<void> {
    const closing = await this.queue.run(participant.id, () => this.closeSessionsOf(participant.id));
    const coverage = { audio: participant.leaseAudio, video: participant.leaseVideo };
    if (options.tail && closing > 0 && coverage.audio + coverage.video > 0) {
      await this.leases.recordTail(participant.userId, coverage);
    }
  }

  async closeCall(callId: string): Promise<void> {
    const participantIds = await this.repository.participantIdsOf(callId);
    await Promise.all(participantIds.map((participantId) => this.queue.run(participantId, () => this.closeSessionsOf(participantId))));
  }

  private async authorised<T>(actor: SfuActor, needsLease: boolean, task: (context: SfuContext) => Promise<T>): Promise<T> {
    const found = await this.repository.findActiveForUser(actor.userId);
    if (!found) {
      throw AppError.of('groupCall.notParticipant');
    }
    const participantId = found.participant.id;
    return this.queue.run(participantId, async () => {
      const context = await this.requireSfuParticipant(actor, needsLease);
      if (context.participant.id !== participantId) {
        throw AppError.of('groupCall.notParticipant');
      }
      return task(context);
    });
  }

  private async requireSfuParticipant(actor: SfuActor, needsLease: boolean): Promise<SfuContext> {
    const found = await this.repository.findActiveForUser(actor.userId);
    if (
      !found ||
      found.call.id !== actor.callId ||
      found.participant.deviceToken !== actor.device ||
      found.participant.authSessionId !== actor.authSessionId
    ) {
      throw AppError.of('groupCall.notParticipant');
    }
    if (found.call.state !== 'active' || !SFU_TOPOLOGIES.has(found.call.topology)) {
      throw AppError.of('groupCall.invalidState');
    }
    if (needsLease && !this.leaseInForce(found.participant)) {
      throw AppError.of('groupCall.leaseUnavailable');
    }
    return found;
  }

  private leaseInForce(participant: GroupParticipantRecord): ParticipantLease | null {
    const lease = leaseOf(participant);
    const now = this.now();
    return lease && lease.expiresAtMs > now && lease.window.coveredUntil > now ? lease : null;
  }

  private requireCoverage(participant: GroupParticipantRecord, open: LeaseCoverage, requested: LeaseCoverage): void {
    const lease = this.leaseInForce(participant);
    if (!lease || open.audio + requested.audio > lease.window.coverage.audio || open.video + requested.video > lease.window.coverage.video) {
      throw AppError.of('groupCall.leaseUnavailable');
    }
  }

  private async requireSession(participant: GroupParticipantRecord): Promise<SfuSessionRecord> {
    const session = await this.repository.openSessionFor(participant.id);
    if (!session) {
      throw AppError.of('groupCall.invalidState');
    }
    return session;
  }

  private async addPublished(
    session: SfuSessionRecord,
    input: { sessionDescription: SessionDescription; tracks: SfuPublishTrack[] },
  ): Promise<SfuNegotiation & { tracks: (SfuPublishTrack & { ok: boolean })[] }> {
    const requested = input.tracks.map((track) => ({ ...track, trackName: `${track.kind}-${randomBytes(9).toString('base64url')}` }));
    const response = await this.provider(() =>
      this.sfu.addLocalTracks(
        session.id,
        input.sessionDescription,
        requested.map(({ mid, trackName }) => ({ mid, trackName })),
      ),
    );
    const matched = requested.map((track, index) => {
      const result = resultFor(response.tracks, track.trackName, index);
      return { track, result: succeeded(result) && result.mid === track.mid ? result : undefined };
    });
    const createdAt = this.now();
    const rows: NewSfuTrack[] = matched.flatMap(({ track, result }) =>
      result
        ? [{ id: randomUUID(), sessionId: session.id, callId: session.callId, direction: 'publish', kind: track.kind, mid: result.mid, trackName: track.trackName, sourceTrackId: null, rid: null, createdAt }]
        : [],
    );
    const accepted = matched.flatMap(({ result }) => (result ? [result] : []));
    await this.persistTracks(session.id, rows, unmatchedMids(response.tracks, accepted));
    return { ...negotiation(response), tracks: matched.map(({ track, result }) => ({ mid: track.mid, kind: track.kind, ok: result !== undefined })) };
  }

  private async persistTracks(sessionId: string, rows: NewSfuTrack[], unmatched: string[]): Promise<void> {
    try {
      await this.repository.insertTracks(rows);
    } catch (error) {
      await this.forceClose(sessionId, [...rows.map((row) => row.mid), ...unmatched]);
      throw error;
    }
    await this.forceClose(sessionId, unmatched);
  }

  private async forceClose(sessionId: string, mids: string[]): Promise<void> {
    if (mids.length === 0) {
      return;
    }
    try {
      await this.sfu.closeTracks(sessionId, mids);
    } catch (err) {
      logger.error({ err, sessionId }, 'Failed to force close unrecorded sfu tracks');
    }
  }

  private async closeSessionsOf(participantId: string): Promise<number> {
    let closing = 0;
    for (const session of await this.repository.unclosedSessionsOf(participantId)) {
      closing += await this.closeSession(session);
    }
    return closing;
  }

  private async closeSession(session: SfuSessionRecord): Promise<number> {
    const open = await this.repository.openTracks(session.id);
    const tracks = [...open.filter((track) => track.direction === 'pull'), ...open.filter((track) => track.direction === 'publish')];
    const requestedAt = this.now();
    await this.repository.markCloseRequested(
      tracks.map((track) => track.id),
      requestedAt,
    );
    await this.repository.markSessionCloseRequested(session.id, requestedAt);
    if (tracks.length > 0) {
      try {
        const response = await this.sfu.closeTracks(
          session.id,
          tracks.map((track) => track.mid),
        );
        await this.markResults(tracks, response.tracks);
      } catch (err) {
        logger.warn({ err, sessionId: session.id }, 'Failed to force close sfu tracks; the close stays requested');
        return tracks.length;
      }
    }
    if ((await this.repository.openTracks(session.id)).length === 0) {
      await this.repository.markSessionClosed(session.id, this.now());
    }
    return tracks.length;
  }

  private async markResults(tracks: SfuTrackRecord[], results: SfuTrackResult[]): Promise<void> {
    const closed = tracks.filter((track) => succeeded(results.find((result) => result.mid === track.mid)));
    await this.repository.markClosed(
      closed.map((track) => track.id),
      this.now(),
    );
  }

  private async provider<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.warn({ err }, 'SFU request failed');
      throw AppError.of('groupCall.sfuFailed');
    }
  }
}
