import type { SessionDescription } from '@/modules/group-calls/group-call.types.js';
import type { SfuProvider, SfuTrackResult, SfuTracksResponse } from '@/modules/group-calls/sfu-client.js';

type Operation = keyof SfuProvider;

const REMOTE_MID_BASE = 100;

export const SFU_ANSWER: SessionDescription = { type: 'answer', sdp: 'v=0 sfu answer' };
export const SFU_OFFER: SessionDescription = { type: 'offer', sdp: 'v=0 sfu offer' };

export interface RemoteTrackRequest {
  sessionId: string;
  trackName: string;
  preferredRid?: string;
}

export class FakeSfu implements SfuProvider {
  readonly log: string[];
  readonly localRequests: { sessionId: string; offer: SessionDescription; tracks: { mid: string; trackName: string }[] }[] = [];
  readonly remoteRequests: { sessionId: string; tracks: RemoteTrackRequest[] }[] = [];
  readonly renegotiations: { sessionId: string; answer: SessionDescription }[] = [];
  readonly ridUpdates: { sessionId: string; tracks: { mid: string; sessionId: string; trackName: string; preferredRid: string }[] }[] = [];
  readonly closes: { sessionId: string; mids: string[]; offer?: SessionDescription }[] = [];
  readonly failingTrackNames = new Set<string>();
  readonly failingCloseMids = new Set<string>();
  private readonly failures = new Map<Operation, number>();
  private readonly gates = new Map<Operation, Promise<void>>();
  private readonly nextMid = new Map<string, number>();
  private sessions = 0;

  constructor(log: string[] = []) {
    this.log = log;
  }

  failNext(operation: Operation, times = 1): void {
    this.failures.set(operation, times);
  }

  hold(operation: Operation): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gates.set(operation, gate);
    return () => {
      this.gates.delete(operation);
      release();
    };
  }

  lastRemoteTracks(): RemoteTrackRequest[] {
    return this.remoteRequests.at(-1)?.tracks ?? [];
  }

  forceClosed(sessionId: string): string[] {
    return this.closes.filter((close) => close.sessionId === sessionId && !close.offer).flatMap((close) => close.mids);
  }

  count(operation: Operation): number {
    return this.log.filter((entry) => entry === `sfu:${operation}`).length;
  }

  async newSession(): Promise<string> {
    await this.enter('newSession');
    this.sessions += 1;
    return `sfu-session-${this.sessions}`;
  }

  async addLocalTracks(sessionId: string, offer: SessionDescription, tracks: { mid: string; trackName: string }[]): Promise<SfuTracksResponse> {
    await this.enter('addLocalTracks');
    this.localRequests.push({ sessionId, offer, tracks });
    return {
      sessionDescription: SFU_ANSWER,
      requiresImmediateRenegotiation: false,
      tracks: tracks.map(({ mid, trackName }) => this.result(mid, trackName)),
    };
  }

  async addRemoteTracks(sessionId: string, tracks: RemoteTrackRequest[]): Promise<SfuTracksResponse> {
    await this.enter('addRemoteTracks');
    this.remoteRequests.push({ sessionId, tracks });
    return {
      sessionDescription: SFU_OFFER,
      requiresImmediateRenegotiation: true,
      tracks: tracks.map(({ trackName }) => this.result(this.allocateMid(sessionId), trackName)),
    };
  }

  async renegotiate(sessionId: string, answer: SessionDescription): Promise<void> {
    await this.enter('renegotiate');
    this.renegotiations.push({ sessionId, answer });
  }

  async updateRids(sessionId: string, tracks: { mid: string; sessionId: string; trackName: string; preferredRid: string }[]): Promise<SfuTrackResult[]> {
    await this.enter('updateRids');
    this.ridUpdates.push({ sessionId, tracks });
    return tracks.map(({ mid }) => ({ mid }));
  }

  async closeTracks(sessionId: string, mids: string[], offer?: SessionDescription): Promise<SfuTracksResponse> {
    await this.enter('closeTracks');
    this.closes.push({ sessionId, mids: [...mids], ...(offer ? { offer } : {}) });
    return {
      ...(offer ? { sessionDescription: SFU_ANSWER } : {}),
      requiresImmediateRenegotiation: false,
      tracks: mids.map((mid) => (this.failingCloseMids.has(mid) ? { mid, errorCode: 'close_failed' } : { mid })),
    };
  }

  async getSession(): Promise<{ mid: string; status: 'active' | 'inactive' | 'initializing'; location: 'local' | 'remote' }[]> {
    await this.enter('getSession');
    return [];
  }

  private async enter(operation: Operation): Promise<void> {
    this.log.push(`sfu:${operation}`);
    await this.gates.get(operation);
    const remaining = this.failures.get(operation) ?? 0;
    if (remaining > 0) {
      this.failures.set(operation, remaining - 1);
      throw new Error(`fake sfu ${operation} failed`);
    }
  }

  private result(mid: string, trackName: string): SfuTrackResult {
    return this.failingTrackNames.has(trackName) ? { mid: '', trackName, errorCode: 'track_failed' } : { mid, trackName };
  }

  private allocateMid(sessionId: string): string {
    const next = this.nextMid.get(sessionId) ?? 0;
    this.nextMid.set(sessionId, next + 1);
    return String(REMOTE_MID_BASE + next);
  }
}
