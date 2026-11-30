export const SIGNAL_QUEUE_TTL_MS = 15_000;
export const SIGNAL_QUEUE_LIMIT = 64;
export const SIGNAL_STALE_MS = 15_000;

export interface QueuedSignalPayload {
  callId: string;
  from: string;
  envelope: string;
}

export interface SignalDelivery {
  socketId: string | null;
  lastBeatAt: number;
  now: number;
}

interface QueuedSignal {
  recipient: string;
  at: number;
  payload: QueuedSignalPayload;
}

export class SignalQueue {
  private readonly queues = new Map<string, QueuedSignal[]>();

  deliver(recipient: string, payload: QueuedSignalPayload, { socketId, lastBeatAt, now }: SignalDelivery, send: (socketId: string) => void): void {
    if (socketId !== null) {
      send(socketId);
      if (now - lastBeatAt < SIGNAL_STALE_MS) {
        return;
      }
    }
    this.enqueue(payload.callId, recipient, payload, now);
  }

  enqueue(callId: string, recipient: string, payload: QueuedSignalPayload, now: number): void {
    const fresh = (this.queues.get(callId) ?? []).filter((entry) => now - entry.at < SIGNAL_QUEUE_TTL_MS);
    if (fresh.length < SIGNAL_QUEUE_LIMIT) {
      fresh.push({ recipient, at: now, payload });
    }
    this.queues.set(callId, fresh);
  }

  take(callId: string, recipient: string, now: number): QueuedSignalPayload[] {
    const queue = this.queues.get(callId);
    if (!queue) {
      return [];
    }
    const isFresh = (entry: QueuedSignal) => now - entry.at < SIGNAL_QUEUE_TTL_MS;
    const taken = queue.filter((entry) => entry.recipient === recipient && isFresh(entry)).map((entry) => entry.payload);
    this.store(callId, queue.filter((entry) => entry.recipient !== recipient && isFresh(entry)));
    return taken;
  }

  drop(callId: string, recipient: string): void {
    const queue = this.queues.get(callId);
    if (queue) {
      this.store(callId, queue.filter((entry) => entry.recipient !== recipient));
    }
  }

  delete(callId: string): void {
    this.queues.delete(callId);
  }

  private store(callId: string, rest: QueuedSignal[]): void {
    if (rest.length === 0) {
      this.queues.delete(callId);
    } else {
      this.queues.set(callId, rest);
    }
  }
}
