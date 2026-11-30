import type { GroupCallBridge } from '../calls/index.js';
import type { GroupCallRepository } from './group-call.repository.js';

export function createGroupCallBridge(repository: GroupCallRepository, enabled: boolean): GroupCallBridge {
  return {
    enabled: () => enabled,
    isInCall: (userId) => repository.isUserInCall(userId),
    relaySecondsForUser: (userId, fromIso, toIso) => repository.relaySecondsForUser(userId, fromIso, toIso),
  };
}
