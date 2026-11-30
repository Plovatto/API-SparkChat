import type { CallBudget } from '@/modules/calls/index.js';
import type { GroupCallMediaControl, GroupParticipantRecord, LeaseGrantResult, LeaseHolder, ParticipantLease } from '@/modules/group-calls/group-call.types.js';
import { coverageFor, planLease, type AdmissionPurpose, type LeaseRequest, type SfuLeases } from '@/modules/group-calls/sfu-lease.js';

export class FakeGroupCallMedia implements GroupCallMediaControl {
  readonly grants: (LeaseRequest & { granted: boolean })[] = [];
  readonly closedParticipants: { participantId: string; userId: string; tail: boolean }[] = [];
  readonly closedCalls: string[] = [];

  constructor(
    private readonly leases: SfuLeases,
    private readonly budget: CallBudget,
    private readonly now: () => number,
  ) {}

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
      const ok = await this.leases.grant({ userId: holder.userId, ...plan.request });
      this.grants.push({ userId: holder.userId, ...plan.request, granted: ok });
      if (ok) {
        leases.set(holder.participantId, plan.lease);
      } else {
        granted = false;
      }
    }
    return { granted, leases };
  }

  closeParticipant(participant: GroupParticipantRecord, options: { tail: boolean }): Promise<void> {
    this.closedParticipants.push({ participantId: participant.id, userId: participant.userId, tail: options.tail });
    return Promise.resolve();
  }

  closeCall(callId: string): Promise<void> {
    this.closedCalls.push(callId);
    return Promise.resolve();
  }

  closed(userId: string, tail?: boolean): boolean {
    return this.closedParticipants.some((closed) => closed.userId === userId && (tail === undefined || closed.tail === tail));
  }
}
