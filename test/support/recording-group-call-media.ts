import type { CallBudget } from '@/modules/calls/index.js';
import { GroupCallMedia } from '@/modules/group-calls/group-call.media.js';
import type { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import type { GroupParticipantRecord } from '@/modules/group-calls/group-call.types.js';
import type { SfuProvider } from '@/modules/group-calls/sfu-client.js';
import { SfuLeases, type LeaseRequest } from '@/modules/group-calls/sfu-lease.js';

export class RecordingSfuLeases extends SfuLeases {
  readonly grants: (LeaseRequest & { granted: boolean })[] = [];

  override async grant(request: LeaseRequest): Promise<boolean> {
    const granted = await super.grant(request);
    this.grants.push({ ...request, granted });
    return granted;
  }
}

export class RecordingGroupCallMedia extends GroupCallMedia {
  readonly closedParticipants: { participantId: string; userId: string; tail: boolean }[] = [];
  readonly closedCalls: string[] = [];

  constructor(
    repository: GroupCallRepository,
    sfu: SfuProvider,
    private readonly recordingLeases: RecordingSfuLeases,
    budget: CallBudget,
    options: { now?: () => number } = {},
  ) {
    super(repository, sfu, recordingLeases, budget, options);
  }

  get grants(): (LeaseRequest & { granted: boolean })[] {
    return this.recordingLeases.grants;
  }

  override closeParticipant(participant: GroupParticipantRecord, options: { tail: boolean }): Promise<void> {
    this.closedParticipants.push({ participantId: participant.id, userId: participant.userId, tail: options.tail });
    return super.closeParticipant(participant, options);
  }

  override closeCall(callId: string): Promise<void> {
    this.closedCalls.push(callId);
    return super.closeCall(callId);
  }

  closed(userId: string, tail?: boolean): boolean {
    return this.closedParticipants.some((closed) => closed.userId === userId && (tail === undefined || closed.tail === tail));
  }
}
