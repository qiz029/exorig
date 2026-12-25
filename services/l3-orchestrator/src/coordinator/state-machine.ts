import type { WorkerState } from '../types.js';

const ALLOWED_TRANSITIONS: Record<WorkerState, ReadonlySet<WorkerState>> = {
  idle: new Set<WorkerState>(['booting', 'provisioning', 'stopped']),
  booting: new Set<WorkerState>([
    'provisioning',
    'restoring',
    'running',
    'unreachable',
    'stopped',
  ]),
  provisioning: new Set<WorkerState>(['restoring', 'stopped']),
  restoring: new Set<WorkerState>(['running', 'stopped']),
  running: new Set<WorkerState>([
    'awaiting_approval',
    'snapshotting',
    'unreachable',
    'stopped',
  ]),
  awaiting_approval: new Set<WorkerState>([
    'running',
    'booting',
    'provisioning',
    'snapshotting',
    'unreachable',
    'stopped',
  ]),
  snapshotting: new Set<WorkerState>(['stopped', 'awaiting_approval']),
  unreachable: new Set<WorkerState>([
    'running',
    'booting',
    'provisioning',
    'stopped',
  ]),
  stopped: new Set<WorkerState>(['booting', 'provisioning', 'idle']),
};

export class InvalidStateTransitionError extends Error {
  readonly workerId: string;
  readonly from: WorkerState;
  readonly to: WorkerState;

  constructor(workerId: string, from: WorkerState, to: WorkerState) {
    super(
      `Invalid worker state transition for "${workerId}": ${from} -> ${to}`,
    );
    this.name = 'InvalidStateTransitionError';
    this.workerId = workerId;
    this.from = from;
    this.to = to;
  }
}

export interface StateTransitionEvent {
  workerId: string;
  tenantId: string;
  from: WorkerState;
  to: WorkerState;
  reason?: string;
  timestamp: string;
}

export function canTransition(from: WorkerState, to: WorkerState): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertTransition(
  workerId: string,
  from: WorkerState,
  to: WorkerState,
): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError(workerId, from, to);
  }
}
