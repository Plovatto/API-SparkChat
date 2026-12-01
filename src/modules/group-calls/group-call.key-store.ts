import type { GroupCallKeyPayload } from './group-call.events.js';

interface CallKeys {
  epoch: number;
  recipients: Map<string, Map<string, GroupCallKeyPayload>>;
}

export class GroupKeyStore {
  private readonly calls = new Map<string, CallKeys>();

  remember(recipient: string, key: GroupCallKeyPayload): void {
    const known = this.calls.get(key.callId);
    const current: CallKeys = known?.epoch === key.epoch ? known : { epoch: key.epoch, recipients: new Map() };
    const senders = current.recipients.get(recipient) ?? new Map<string, GroupCallKeyPayload>();
    senders.set(key.from, key);
    current.recipients.set(recipient, senders);
    this.calls.set(key.callId, current);
  }

  latestFor(callId: string, recipient: string, epoch: number): GroupCallKeyPayload[] {
    const current = this.calls.get(callId);
    return current?.epoch === epoch ? [...(current.recipients.get(recipient)?.values() ?? [])] : [];
  }

  delete(callId: string): void {
    this.calls.delete(callId);
  }
}
