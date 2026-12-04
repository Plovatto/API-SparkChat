import type { TurnCredential } from './turn-credentials.js';

export const CREDENTIAL_REUSE_MIN_REMAINING_MS = 45 * 60_000;
export const RETIRED_CREDENTIAL_GRACE_MS = 75_000;

export interface HeldCredential {
  credential: TurnCredential;
  expiresAtMs: number;
}

export interface RetiredCredentials<Owner> {
  owner: Owner;
  usernames: string[];
}

interface Retirement<Owner> extends RetiredCredentials<Owner> {
  key: string;
  dueAtMs: number;
}

export class TurnCredentialStore<Owner> {
  private readonly held = new Map<string, HeldCredential>();
  private retiring: Retirement<Owner>[] = [];

  constructor(private readonly keyOf: (owner: Owner) => string) {}

  hold(owner: Owner, credential: TurnCredential, expiresAtMs: number): void {
    this.held.set(this.keyOf(owner), { credential, expiresAtMs });
  }

  reusable(owner: Owner, nowMs: number): HeldCredential | null {
    const held = this.held.get(this.keyOf(owner));
    return held !== undefined && held.expiresAtMs - nowMs >= CREDENTIAL_REUSE_MIN_REMAINING_MS ? held : null;
  }

  retire(owner: Owner, usernames: string[], nowMs: number): void {
    if (usernames.length > 0) {
      this.retiring.push({ owner, usernames, key: this.keyOf(owner), dueAtMs: nowMs + RETIRED_CREDENTIAL_GRACE_MS });
    }
  }

  takeDue(nowMs: number): RetiredCredentials<Owner>[] {
    const due = this.retiring.filter((entry) => entry.dueAtMs <= nowMs);
    this.retiring = this.retiring.filter((entry) => entry.dueAtMs > nowMs);
    return due.map(({ owner, usernames }) => ({ owner, usernames }));
  }

  forget(owner: Owner): void {
    const key = this.keyOf(owner);
    this.held.delete(key);
    this.retiring = this.retiring.filter((entry) => entry.key !== key);
  }
}
