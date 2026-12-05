import { randomBytes, randomUUID } from 'node:crypto';
import { logger } from '../../config/logger.js';
import { AppError } from '../../lib/app-error.js';
import { KeyedSerialQueue } from '../../lib/keyed-serial-queue.js';
import type { CallBudget } from '../calls/index.js';
import type { QuotaLevel } from '../realtime-quota/index.js';
import { leaseInForce, type GroupCallRepository } from './group-call.repository.js';
import {
  CAMERA_RIDS,
  isAudioKind,
  MAX_LAYER_UPDATES_PER_REQUEST,
  MAX_PULLS_PER_REQUEST,
  SFU_RESTART_COOLDOWN_MS,
  SFU_TOPOLOGIES,
  type CallSerializer,
  type CountedPull,
  type GroupCallMediaControl,
  type GroupCallMediaRoutes,
  type GroupCallRecord,
  type GroupParticipantRecord,
  type LeaseGrantResult,
  type LeaseHolder,
  type MaintainedCall,
  type MediaMaintenanceResult,
  type NewSfuTrack,
  type ParticipantLease,
  type ScreenClaims,
  type SessionDescription,
  type SfuActor,
  type SfuNegotiation,
  type SfuPublishTrack,
  type SfuPullRequest,
  type SfuSessionRecord,
  type SfuTrackKind,
  type SfuTrackRecord,
  type SimulcastLayer,
  type SourcesListener,
} from './group-call.types.js';
import { isSessionGone, SFU_MAX_TRACKS_PER_REQUEST, type SfuProvider, type SfuSessionTrack, type SfuTrackResult, type SfuTracksResponse } from './sfu-client.js';
import {
  commitmentBytes,
  coverageFor,
  nextLeaseWindow,
  planLease,
  SFU_CLOSE_GRACE_MS,
  SFU_LEASE_MS,
  SFU_RENEW_BEFORE_EXPIRY_MS,
  videoAllowed,
  type AdmissionPurpose,
  type LeaseCoverage,
  type SfuLeases,
} from './sfu-lease.js';
import { assertAnswer, assertOffer, assertPublishOffer } from './sfu-sdp.js';

export const SFU_RETRY_BACKOFF_BASE_MS = 2000;
export const SFU_RETRY_BACKOFF_MAX_MS = 60_000;
const ORPHAN_TRACK_NAME = 'orphan';
const CLOSE_RETRY_PREFIX = 'close:';
const RIDS_RETRY_PREFIX = 'rids:';
const NO_COVERAGE: LeaseCoverage = { audio: 0, video: 0 };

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
  const audio = kinds.filter(isAudioKind).length;
  return { audio, video: kinds.length - audio };
}

function isOpenPublished(track: SfuTrackRecord, kind: SfuTrackKind): boolean {
  return track.direction === 'publish' && track.kind === kind && track.closeRequestedAt === null;
}

function isOpenScreen(track: SfuTrackRecord): boolean {
  return isOpenPublished(track, 'screen');
}

function invalidPayload(): AppError {
  return AppError.of('validation.invalidPayload');
}

function excessPulls(pulls: CountedPull[], allowed: number): SfuTrackRecord[] {
  const pending = pulls.filter((pull) => pull.track.closeRequestedAt !== null).length;
  const excess = pulls.length - allowed - pending;
  if (excess <= 0) {
    return [];
  }
  return pulls
    .map((pull, index) => ({ pull, index }))
    .filter(({ pull }) => pull.track.closeRequestedAt === null)
    .sort((a, b) => Number(b.pull.sourceClosing) - Number(a.pull.sourceClosing) || b.index - a.index)
    .slice(0, excess)
    .map(({ pull }) => pull.track);
}

function bySession<T extends { sessionId: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    groups.set(item.sessionId, [...(groups.get(item.sessionId) ?? []), item]);
  }
  return groups;
}

export class GroupCallMedia implements GroupCallMediaControl, GroupCallMediaRoutes {
  private readonly queue = new KeyedSerialQueue();
  private readonly suspects = new Map<string, { participantId: string; since: number }>();
  private readonly backoff = new Map<string, { failures: number; nextAt: number }>();
  private readonly overrunCovered = new Map<string, LeaseCoverage>();
  private readonly restartedAt = new Map<string, number>();
  private maintaining = false;
  private sourcesListener: SourcesListener = () => undefined;
  private screenClaims: ScreenClaims = () => Promise.resolve(false);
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
      await this.requireBelowHardStop();
      if (open) {
        this.takeRestartSlot(participant.id);
        await this.closeSession(open);
        this.sourcesListener(call.id);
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
      const screenAudioWithoutScreen = kinds.includes('screenAudio') && !kinds.includes('screen') && !open.some(isOpenScreen);
      if (
        new Set(kinds).size !== kinds.length ||
        kinds.some(kindTaken) ||
        screenAudioWithoutScreen ||
        input.tracks.some((track) => open.some((existing) => existing.mid === track.mid))
      ) {
        throw AppError.of('groupCall.invalidState');
      }
      await this.requireBelowHardStop();
      if (!kinds.includes('screen')) {
        return this.addPublished(session, input);
      }
      return this.screenExclusive(call.id, async () => {
        if ((await this.repository.openScreenOwner(call.id)) !== null || (await this.screenClaims(call.id, participant.userId))) {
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
      const level = await this.requireBelowHardStop();
      const pulls: { item: SfuPullRequest; source: { track: SfuTrackRecord; sessionId: string }; rid: string | null }[] = [];
      for (const item of input.tracks) {
        if (item.userId === participant.userId) {
          throw AppError.of('groupCall.notAllowed');
        }
        const source = await this.repository.findOpenPublished(call.id, item.userId, item.kind);
        if (!source) {
          throw AppError.of('groupCall.notFound');
        }
        if (pulls.some((pull) => pull.source.track.id === source.track.id)) {
          throw AppError.of('groupCall.invalidState');
        }
        pulls.push({ item, source, rid: item.kind === 'camera' ? cameraRid(level, item.layer) : null });
      }
      await this.closeRepeatedPulls(
        session.id,
        pulls.map((pull) => pull.source.track.id),
      );
      this.requireCoverage(participant, await this.repository.openPullCounts(participant.id), videoCount(pulls.map((pull) => pull.item.kind)));
      const response = await this.provider(
        () =>
          this.sfu.addRemoteTracks(
            session.id,
            pulls.map(({ source, rid }) => ({ sessionId: source.sessionId, trackName: source.track.trackName, ...(rid ? { preferredRid: rid } : {}) })),
          ),
        session,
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
      await this.persistTracks(session, rows, unmatchedMids(response.tracks, accepted.map((entry) => entry.result)));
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
      const screenAudio = owned.some(isOpenScreen) ? open.filter((track) => isOpenPublished(track, 'screenAudio') && !owned.includes(track)) : [];
      await this.repository.markCloseRequested(
        [...owned, ...screenAudio].map((track) => track.id),
        this.now(),
      );
      if (owned.some((track) => track.direction === 'publish')) {
        this.sourcesListener(session.callId);
      }
      const response = await this.provider(() => this.sfu.closeTracks(session.id, mids, offer));
      await this.markResults(owned, response.tracks);
      await this.forceCloseTracks(session.id, screenAudio);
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
        logger.warn({ reason: 'no-coverage', level, purpose }, 'SFU lease refused');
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
      const current = leaseInForce(participant, this.now());
      if (!current) {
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

  async runMaintenance(liveCalls: MaintainedCall[], options: { serialize?: CallSerializer } = {}): Promise<MediaMaintenanceResult> {
    return this.exclusive({ expired: [], endCalls: [] }, () => this.maintain(liveCalls, options.serialize ?? ((_callId, task) => task())));
  }

  async maintainLeftovers(): Promise<void> {
    await this.exclusive(undefined, () => this.settleCloses());
  }

  async retryCloses(): Promise<void> {
    const retried = new Set<string>();
    for (const session of await this.repository.overdueSessions(this.now())) {
      retried.add(session.id);
      await this.withBackoff(`${CLOSE_RETRY_PREFIX}${session.id}`, 'Failed to retry an sfu close', () =>
        this.queue.run(session.participantId, () => this.retrySession(session.id)),
      );
    }
    for (const key of [...this.backoff.keys()]) {
      if (key.startsWith(CLOSE_RETRY_PREFIX) && !retried.has(key.slice(CLOSE_RETRY_PREFIX.length))) {
        this.backoff.delete(key);
      }
    }
    await this.reconcileSuspects(retried);
  }

  async closeLeftovers(): Promise<void> {
    await this.exclusive(undefined, async () => {
      for (const session of await this.repository.unclosedSessions()) {
        await this.withBackoff(`${CLOSE_RETRY_PREFIX}${session.id}`, 'Failed to close a leftover sfu session', () =>
          this.queue.run(session.participantId, () => this.closeLeftoverSession(session.id)),
        );
      }
      await this.retryCloses();
    });
  }

  onSourcesChanged(listener: SourcesListener): void {
    this.sourcesListener = listener;
  }

  useScreenClaims(claims: ScreenClaims): void {
    this.screenClaims = claims;
  }

  screenExclusive<T>(callId: string, task: () => Promise<T>): Promise<T> {
    return this.queue.run(`screen:${callId}`, task);
  }

  async enforceLevel(): Promise<void> {
    const { level } = await this.budget.snapshot();
    if (!videoAllowed(level)) {
      await this.closeEverySession();
    } else if (level !== 'normal') {
      await this.lowerCameraLayers();
    }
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

  private takeRestartSlot(participantId: string): void {
    const nowMs = this.now();
    for (const [id, at] of this.restartedAt) {
      if (nowMs - at >= SFU_RESTART_COOLDOWN_MS) {
        this.restartedAt.delete(id);
      }
    }
    if (this.restartedAt.has(participantId)) {
      throw AppError.of('rateLimit.api');
    }
    this.restartedAt.set(participantId, nowMs);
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
    if (needsLease && !leaseInForce(found.participant, this.now())) {
      throw AppError.of('groupCall.leaseUnavailable');
    }
    return found;
  }

  private requireCoverage(participant: GroupParticipantRecord, open: LeaseCoverage, requested: LeaseCoverage): void {
    const lease = leaseInForce(participant, this.now());
    if (!lease || open.audio + requested.audio > lease.window.coverage.audio || open.video + requested.video > lease.window.coverage.video) {
      throw AppError.of('groupCall.leaseUnavailable');
    }
  }

  private async requireBelowHardStop(): Promise<QuotaLevel> {
    const { level } = await this.budget.snapshot();
    if (!videoAllowed(level)) {
      throw AppError.of('groupCall.notAllowed');
    }
    return level;
  }

  private async requireSession(participant: GroupParticipantRecord): Promise<SfuSessionRecord> {
    const session = await this.repository.openSessionFor(participant.id);
    if (!session) {
      throw AppError.of('groupCall.invalidState');
    }
    return session;
  }

  private async closeRepeatedPulls(sessionId: string, sourceTrackIds: string[]): Promise<void> {
    const repeated = (await this.repository.openTracks(sessionId)).filter(
      (track) => track.direction === 'pull' && track.sourceTrackId !== null && sourceTrackIds.includes(track.sourceTrackId),
    );
    if (repeated.length === 0) {
      return;
    }
    await this.forceCloseTracks(sessionId, repeated);
    if ((await this.repository.openTracks(sessionId)).some((track) => repeated.some((stale) => stale.id === track.id))) {
      throw AppError.of('groupCall.sfuFailed');
    }
  }

  private async addPublished(
    session: SfuSessionRecord,
    input: { sessionDescription: SessionDescription; tracks: SfuPublishTrack[] },
  ): Promise<SfuNegotiation & { tracks: (SfuPublishTrack & { ok: boolean })[] }> {
    const requested = input.tracks.map((track) => ({ ...track, trackName: `${track.kind}-${randomBytes(9).toString('base64url')}` }));
    const response = await this.provider(
      () =>
        this.sfu.addLocalTracks(
          session.id,
          input.sessionDescription,
          requested.map(({ mid, trackName }) => ({ mid, trackName })),
        ),
      session,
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
    await this.persistTracks(session, rows, unmatchedMids(response.tracks, accepted));
    const dropped = rows.some((row) => row.kind === 'screenAudio') ? await this.closeScreenAudioWithoutScreen(session.id) : [];
    if (rows.length > dropped.length) {
      this.sourcesListener(session.callId);
    }
    return {
      ...negotiation(response),
      tracks: matched.map(({ track, result }) => ({ mid: track.mid, kind: track.kind, ok: result !== undefined && !dropped.includes(track.mid) })),
    };
  }

  private async closeScreenAudioWithoutScreen(sessionId: string): Promise<string[]> {
    const open = await this.repository.openTracks(sessionId);
    const lone = open.some(isOpenScreen) ? [] : open.filter((track) => isOpenPublished(track, 'screenAudio'));
    await this.forceCloseTracks(sessionId, lone);
    return lone.map((track) => track.mid);
  }

  private async persistTracks(session: SfuSessionRecord, rows: NewSfuTrack[], unmatched: string[]): Promise<void> {
    try {
      await this.repository.insertTracks(rows);
    } catch (error) {
      await this.forceClose(session, [...rows.map((row) => row.mid), ...unmatched]);
      throw error;
    }
    await this.forceClose(session, unmatched);
  }

  private async forceClose(session: SfuSessionRecord, mids: string[]): Promise<void> {
    if (mids.length === 0) {
      return;
    }
    try {
      const response = await this.sfu.closeTracks(session.id, mids);
      if (!mids.every((mid) => succeeded(response.tracks.find((result) => result.mid === mid)))) {
        this.suspect(session);
      }
    } catch (err) {
      if (isSessionGone(err)) {
        return;
      }
      logger.error({ err, sessionId: session.id }, 'Failed to force close unrecorded sfu tracks');
      this.suspect(session);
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
    await this.repository.markSessionCloseRequested(session.id, this.now());
    if (!(await this.forceCloseTracks(session.id, tracks))) {
      return tracks.length;
    }
    if ((await this.repository.openTracks(session.id)).length === 0) {
      await this.markSessionClosed(session.id);
    }
    return tracks.length;
  }

  private async forceCloseTracks(sessionId: string, tracks: SfuTrackRecord[]): Promise<boolean> {
    if (tracks.length === 0) {
      return true;
    }
    await this.repository.markCloseRequested(
      tracks.map((track) => track.id),
      this.now(),
    );
    try {
      const response = await this.sfu.closeTracks(
        sessionId,
        tracks.map((track) => track.mid),
      );
      await this.markResults(tracks, response.tracks);
      return true;
    } catch (err) {
      if (isSessionGone(err)) {
        await this.repository.markClosed(
          tracks.map((track) => track.id),
          this.now(),
        );
        return true;
      }
      logger.warn({ err, sessionId }, 'Failed to force close sfu tracks; the close stays requested');
      return false;
    }
  }

  private async maintain(liveCalls: MaintainedCall[], serialize: CallSerializer): Promise<MediaMaintenanceResult> {
    const result: MediaMaintenanceResult = { expired: [], endCalls: [] };
    const expiring: GroupParticipantRecord[] = [];
    const kept: string[] = [];
    for (const entry of liveCalls) {
      await this.guarded('Group call media maintenance failed', async () => {
        const outcome = await serialize(entry.call.id, () => this.leaseStep(entry));
        expiring.push(...outcome.expired);
        kept.push(...outcome.kept);
        if (outcome.end) {
          result.endCalls.push({ callId: entry.call.id, reason: 'quota-exhausted' });
        }
      });
    }
    const level = await this.levelOrNull();
    if (level !== null && !videoAllowed(level)) {
      await this.guarded('Failed to enforce the quota level on the sfu', () => this.enforceLevel());
    }
    for (const { id: participantId } of expiring) {
      let report = true;
      await this.guarded('Failed to close the media of an expired participant', async () => {
        report = await this.queue.run(participantId, () => this.closeExpired(participantId));
      });
      if (report) {
        result.expired.push(participantId);
      }
    }
    for (const participantId of kept) {
      await this.guarded('Failed to close pulls beyond the lease', () => this.queue.run(participantId, () => this.closeExcessPulls(participantId)));
    }
    await this.settleCloses();
    await this.guarded('Failed to enforce the quota level on the sfu', () => this.enforceLevel());
    return result;
  }

  private async settleCloses(): Promise<void> {
    await this.guarded('Failed to retry sfu closes', () => this.retryCloses());
    await this.guarded('Failed to record sfu overruns', () => this.recordOverruns());
  }

  private async exclusive<T>(idle: T, task: () => Promise<T>): Promise<T> {
    if (this.maintaining) {
      return idle;
    }
    this.maintaining = true;
    try {
      return await task();
    } finally {
      this.maintaining = false;
    }
  }

  private async closeExpired(participantId: string): Promise<boolean> {
    const participant = await this.repository.findParticipant(participantId);
    if (!participant || participant.leftAt !== null || leaseInForce(participant, this.now())) {
      return false;
    }
    await this.closeSessionsOf(participantId);
    return true;
  }

  private async leaseStep({ call: listed, live }: MaintainedCall): Promise<{ expired: GroupParticipantRecord[]; kept: string[]; end: boolean }> {
    const call = await this.repository.findById(listed.id);
    if (!call || call.state !== 'active') {
      return { expired: [], kept: [], end: false };
    }
    const onSfu = SFU_TOPOLOGIES.has(call.topology);
    const participants = await this.repository.activeParticipants(call.id);
    const level = onSfu ? await this.levelOrNull() : null;
    const renewed = new Set<string>();
    if (level !== null && videoAllowed(level)) {
      for (const participant of participants.filter(live)) {
        await this.guarded('Failed to renew an sfu lease', async () => {
          if (await this.renew(participant, participants.length, level)) {
            renewed.add(participant.id);
          }
        });
      }
    }
    const now = this.now();
    const expired = onSfu ? participants.filter((participant) => !renewed.has(participant.id) && !leaseInForce(participant, now)) : [];
    const kept = participants.filter((participant) => !expired.includes(participant)).map((participant) => participant.id);
    return { expired, kept, end: level !== null && !videoAllowed(level) };
  }

  private async renew(participant: GroupParticipantRecord, activeCount: number, level: QuotaLevel): Promise<boolean> {
    const now = this.now();
    const current = leaseInForce(participant, now);
    if (!current || current.expiresAtMs - now > SFU_RENEW_BEFORE_EXPIRY_MS) {
      return false;
    }
    const next = nextLeaseWindow(coverageFor(activeCount, level), now);
    if (commitmentBytes(current.window, next, now) === 0) {
      return false;
    }
    if (!(await this.leases.grant({ userId: participant.userId, previous: current.window, next, purpose: 'renew' }))) {
      return false;
    }
    return this.repository.setLease(participant.id, { window: next, expiresAtMs: now + SFU_LEASE_MS });
  }

  private async levelOrNull(): Promise<QuotaLevel | null> {
    try {
      return (await this.budget.snapshot()).level;
    } catch (err) {
      logger.error({ err }, 'Failed to read the quota level for sfu maintenance');
      return null;
    }
  }

  private async closeExcessPulls(participantId: string): Promise<void> {
    const participant = await this.repository.findParticipant(participantId);
    if (!participant || participant.leftAt !== null) {
      return;
    }
    const coverage = leaseInForce(participant, this.now())?.window.coverage ?? NO_COVERAGE;
    const pulls = await this.repository.countedPulls(participant.id);
    const excess = [
      ...excessPulls(
        pulls.filter((pull) => isAudioKind(pull.track.kind)),
        coverage.audio,
      ),
      ...excessPulls(
        pulls.filter((pull) => !isAudioKind(pull.track.kind)),
        coverage.video,
      ),
    ];
    for (const [sessionId, tracks] of bySession(excess)) {
      await this.forceCloseTracks(sessionId, tracks);
    }
  }

  private async retrySession(sessionId: string): Promise<boolean> {
    const session = await this.repository.findSession(sessionId);
    if (!session || session.closedAt !== null) {
      return true;
    }
    const whole = session.closeRequestedAt !== null;
    const open = await this.repository.openTracks(session.id);
    const pending = whole ? open : open.filter((track) => track.closeRequestedAt !== null);
    await this.forceCloseTracks(session.id, pending);
    const stillOpen = await this.repository.openTracks(session.id);
    const failed = stillOpen.filter((track) => pending.some((candidate) => candidate.id === track.id));
    if ((failed.length > 0 || this.suspects.has(session.id)) && !(await this.reconcile(session, failed))) {
      return false;
    }
    return this.closeIfDone(session.id);
  }

  private async closeLeftoverSession(sessionId: string): Promise<boolean> {
    const session = await this.repository.findSession(sessionId);
    if (!session || session.closedAt !== null) {
      return true;
    }
    if (!(await this.reconcile(session, await this.repository.openTracks(session.id)))) {
      return false;
    }
    await this.forceCloseTracks(session.id, await this.repository.openTracks(session.id));
    return this.closeIfDone(session.id);
  }

  private async reconcile(session: SfuSessionRecord, unconfirmed: SfuTrackRecord[]): Promise<boolean> {
    let reported: SfuSessionTrack[];
    try {
      reported = await this.sfu.getSession(session.id);
    } catch (err) {
      if (!isSessionGone(err)) {
        logger.warn({ err, sessionId: session.id }, 'Failed to read an sfu session; its closes stay requested');
        return false;
      }
      reported = [];
    }
    const active = reported.filter((track) => track.status !== 'inactive');
    const gone = unconfirmed.filter((track) => !active.some((reportedTrack) => reportedTrack.mid === track.mid));
    await this.repository.markClosed(
      gone.map((track) => track.id),
      this.now(),
    );
    const rows = await this.repository.openTracks(session.id);
    const orphans = active.filter((track) => !rows.some((row) => row.mid === track.mid));
    if (orphans.length === 0) {
      return true;
    }
    return this.closeOrphans(session, orphans);
  }

  private async closeOrphans(session: SfuSessionRecord, orphans: SfuSessionTrack[]): Promise<boolean> {
    const now = this.now();
    const rows: NewSfuTrack[] = orphans.map((orphan) => ({
      id: randomUUID(),
      sessionId: session.id,
      callId: session.callId,
      direction: orphan.location === 'local' ? 'publish' : 'pull',
      kind: 'camera',
      mid: orphan.mid,
      trackName: ORPHAN_TRACK_NAME,
      sourceTrackId: null,
      rid: null,
      createdAt: now,
    }));
    await this.repository.insertOrphansForClose(session.id, rows, now);
    const tracks = (await this.repository.openTracks(session.id)).filter((track) => rows.some((row) => row.id === track.id));
    await this.forceCloseTracks(session.id, tracks);
    const open = await this.repository.openTracks(session.id);
    return !open.some((track) => rows.some((row) => row.id === track.id));
  }

  private async closeIfDone(sessionId: string): Promise<boolean> {
    const session = await this.repository.findSession(sessionId);
    if (!session || session.closedAt !== null || session.closeRequestedAt === null) {
      return true;
    }
    if ((await this.repository.openTracks(sessionId)).length > 0) {
      return false;
    }
    await this.markSessionClosed(sessionId);
    return true;
  }

  private async reconcileSuspects(skip: Set<string>): Promise<void> {
    for (const [sessionId, suspect] of [...this.suspects]) {
      if (skip.has(sessionId)) {
        continue;
      }
      await this.withBackoff(`suspect:${sessionId}`, 'Failed to reconcile an sfu session', async () => {
        const settled = await this.queue.run(suspect.participantId, async () => {
          const session = await this.repository.findSession(sessionId);
          return !session || ((await this.reconcile(session, [])) && (await this.closeIfDone(sessionId)));
        });
        if (settled && this.now() - suspect.since >= SFU_CLOSE_GRACE_MS) {
          this.suspects.delete(sessionId);
        }
        return settled;
      });
    }
  }

  private async recordOverruns(): Promise<void> {
    const now = this.now();
    const before = now - SFU_CLOSE_GRACE_MS;
    const sessions = await this.repository.overdueSessions(before);
    for (const sessionId of [...this.overrunCovered.keys()]) {
      if (!sessions.some((session) => session.id === sessionId)) {
        this.overrunCovered.delete(sessionId);
      }
    }
    for (const session of sessions) {
      await this.guarded('Failed to record an sfu overrun', async () => {
        const coverage = await this.overrunCoverage(session, before);
        const inPeriod = session.overrunUntil !== null && session.overrunUntil > now;
        const covered = inPeriod ? (this.overrunCovered.get(session.id) ?? NO_COVERAGE) : NO_COVERAGE;
        const added = { audio: Math.max(0, coverage.audio - covered.audio), video: Math.max(0, coverage.video - covered.video) };
        if (added.audio + added.video === 0) {
          return;
        }
        await this.leases.recordOverrun(session.userId, added);
        if (!inPeriod) {
          await this.repository.setOverrunUntil(session.id, now + SFU_LEASE_MS);
        }
        this.overrunCovered.set(session.id, { audio: Math.max(covered.audio, coverage.audio), video: Math.max(covered.video, coverage.video) });
      });
    }
  }

  private async overrunCoverage(session: SfuSessionRecord, before: number): Promise<LeaseCoverage> {
    const whole = session.closeRequestedAt !== null && session.closeRequestedAt <= before;
    const overdue = (track: SfuTrackRecord) => whole || (track.closeRequestedAt !== null && track.closeRequestedAt <= before);
    const pulls = (await this.repository.openTracks(session.id)).filter((track) => track.direction === 'pull' && overdue(track));
    const counted = videoCount(pulls.map((track) => track.kind));
    if (!whole) {
      return counted;
    }
    const participant = await this.repository.findParticipant(session.participantId);
    return {
      audio: Math.max(counted.audio, participant?.leaseAudio ?? 0),
      video: Math.max(counted.video, participant?.leaseVideo ?? 0),
    };
  }

  private async lowerCameraLayers(): Promise<void> {
    const pulls = (await this.repository.openVideoPulls()).filter(
      ({ track }) => track.kind === 'camera' && track.rid === CAMERA_RIDS.high && track.closeRequestedAt === null,
    );
    for (const [sessionId, group] of bySession(pulls.map((pull) => ({ ...pull, sessionId: pull.track.sessionId })))) {
      await this.withBackoff(`${RIDS_RETRY_PREFIX}${sessionId}`, 'Failed to move sfu camera pulls to the low layer', async () => {
        const results = await this.sfu.updateRids(
          sessionId,
          group.map((pull) => ({ mid: pull.track.mid, sessionId: pull.publisherSessionId, trackName: pull.publisherTrackName, preferredRid: CAMERA_RIDS.low })),
        );
        const lowered = group.filter((pull) => succeeded(results.find((result) => result.mid === pull.track.mid)));
        await this.repository.setRid(
          lowered.map((pull) => pull.track.id),
          CAMERA_RIDS.low,
        );
        return lowered.length === group.length;
      });
    }
  }

  private async markSessionClosed(sessionId: string): Promise<void> {
    await this.repository.markSessionClosed(sessionId, this.now());
    this.backoff.delete(`${RIDS_RETRY_PREFIX}${sessionId}`);
  }

  private async closeEverySession(): Promise<void> {
    for (const session of await this.repository.unclosedSessions()) {
      if (session.closeRequestedAt === null) {
        await this.guarded('Failed to force close an sfu session at the hard stop', () => this.queue.run(session.participantId, () => this.closeSession(session)));
      }
    }
  }

  private async withBackoff(key: string, message: string, task: () => Promise<boolean>): Promise<void> {
    const previous = this.backoff.get(key);
    if (previous && previous.nextAt > this.now()) {
      return;
    }
    let settled = false;
    try {
      settled = await task();
    } catch (err) {
      logger.error({ err }, message);
    }
    if (settled) {
      this.backoff.delete(key);
      return;
    }
    const failures = (previous?.failures ?? 0) + 1;
    this.backoff.set(key, { failures, nextAt: this.now() + Math.min(SFU_RETRY_BACKOFF_MAX_MS, SFU_RETRY_BACKOFF_BASE_MS * 2 ** (failures - 1)) });
  }

  private async guarded(message: string, task: () => Promise<unknown>): Promise<void> {
    try {
      await task();
    } catch (err) {
      logger.error({ err }, message);
    }
  }

  private async markResults(tracks: SfuTrackRecord[], results: SfuTrackResult[]): Promise<void> {
    const closed = tracks.filter((track) => succeeded(results.find((result) => result.mid === track.mid)));
    await this.repository.markClosed(
      closed.map((track) => track.id),
      this.now(),
    );
  }

  private async provider<T>(task: () => Promise<T>, addingTo?: SfuSessionRecord): Promise<T> {
    try {
      return await task();
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.warn({ err }, 'SFU request failed');
      if (addingTo) {
        this.suspect(addingTo);
      }
      throw AppError.of('groupCall.sfuFailed');
    }
  }

  private suspect(session: SfuSessionRecord): void {
    this.suspects.set(session.id, { participantId: session.participantId, since: this.now() });
  }
}
