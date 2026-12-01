import { DIRECT_RETRY_MS, DIRECT_RETURN_DELAY_MS, MIGRATION_TIMEOUT_MS, type GroupTopology } from './group-call.types.js';

export interface TopologyState {
  topology: GroupTopology;
  directAt: number | null;
  migrationStartedAt: number | null;
  ready: string[];
}

export type TopologyEvent =
  | { type: 'participants'; active: string[]; now: number }
  | { type: 'tick'; active: string[]; now: number }
  | { type: 'ready'; userId: string; active: string[]; now: number };

export interface TopologyStep {
  state: TopologyState;
  changed: boolean;
  closeSfu: boolean;
  needsLeases: boolean;
}

export const INITIAL_TOPOLOGY: TopologyState = { topology: 'direct', directAt: null, migrationStartedAt: null, ready: [] };

function unchanged(state: TopologyState): TopologyStep {
  return { state, changed: false, closeSfu: false, needsLeases: false };
}

function movedTo(state: TopologyState, effects: Partial<Pick<TopologyStep, 'closeSfu' | 'needsLeases'>> = {}): TopologyStep {
  return { state, changed: true, closeSfu: false, needsLeases: false, ...effects };
}

function onSfu(directAt: number | null): TopologyState {
  return { topology: 'sfu', directAt, migrationStartedAt: null, ready: [] };
}

function stepGroup(state: TopologyState): TopologyStep {
  if (state.topology === 'sfu' && state.directAt === null) return unchanged(state);
  return movedTo(onSfu(null), { needsLeases: state.topology === 'direct' });
}

function stepAlone(state: TopologyState): TopologyStep {
  if (state.topology === 'direct') return unchanged(state);
  return movedTo(INITIAL_TOPOLOGY, { closeSfu: true });
}

function stepReturning(state: TopologyState, event: TopologyEvent): TopologyStep {
  if (state.directAt === null) return movedTo(onSfu(event.now + DIRECT_RETURN_DELAY_MS));
  if (event.type !== 'tick' || event.now < state.directAt) return unchanged(state);
  return movedTo({ topology: 'to-direct', directAt: null, migrationStartedAt: event.now, ready: [] });
}

function stepMigrating(state: TopologyState, event: TopologyEvent): TopologyStep {
  if (event.type === 'participants') return movedTo(onSfu(event.now + DIRECT_RETURN_DELAY_MS));
  if (event.type === 'tick' && state.migrationStartedAt !== null && event.now - state.migrationStartedAt >= MIGRATION_TIMEOUT_MS) {
    return movedTo(onSfu(event.now + DIRECT_RETRY_MS));
  }
  const ready = state.ready.filter((userId) => event.active.includes(userId));
  if (event.type === 'ready' && event.active.includes(event.userId) && !ready.includes(event.userId)) ready.push(event.userId);
  if (event.active.every((userId) => ready.includes(userId))) return movedTo(INITIAL_TOPOLOGY, { closeSfu: true });
  const same = ready.length === state.ready.length && ready.every((userId) => state.ready.includes(userId));
  return same ? unchanged(state) : movedTo({ ...state, ready });
}

export function stepTopology(state: TopologyState, event: TopologyEvent): TopologyStep {
  if (event.active.length >= 3) return stepGroup(state);
  if (event.active.length <= 1) return stepAlone(state);
  switch (state.topology) {
    case 'direct':
      return unchanged(state);
    case 'sfu':
      return stepReturning(state, event);
    case 'to-direct':
      return stepMigrating(state, event);
  }
}
