import { vi } from 'vitest';
import type { TurnCredential, TurnProvider } from '@/modules/calls/turn-credentials.js';

export interface FakeTurn extends TurnProvider {
  failGenerate: boolean;
  failRevoke: boolean;
  holdNextGenerate: Promise<void> | null;
  holdNextRevoke: Promise<void> | null;
  generated: number;
  revoked: string[];
  generateSpy: ReturnType<typeof vi.fn<(ttlSeconds: number) => void>>;
}

export function fakeTurn(): FakeTurn {
  const turn: FakeTurn = {
    failGenerate: false,
    failRevoke: false,
    holdNextGenerate: null,
    holdNextRevoke: null,
    generated: 0,
    revoked: [],
    generateSpy: vi.fn<(ttlSeconds: number) => void>(),
    async generate(ttlSeconds: number): Promise<TurnCredential> {
      turn.generateSpy(ttlSeconds);
      const hold = turn.holdNextGenerate;
      turn.holdNextGenerate = null;
      if (hold) {
        await hold;
      }
      if (turn.failGenerate) {
        throw new Error('cloudflare down');
      }
      turn.generated += 1;
      const username = `turn-user-${turn.generated}`;
      return {
        username,
        iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:turn.cloudflare.com:3478'], username, credential: `secret-${turn.generated}` }],
      };
    },
    async revoke(username: string): Promise<void> {
      const hold = turn.holdNextRevoke;
      turn.holdNextRevoke = null;
      if (hold) {
        await hold;
      }
      if (turn.failRevoke) {
        throw new Error('cloudflare down');
      }
      turn.revoked.push(username);
    },
  };
  return turn;
}
