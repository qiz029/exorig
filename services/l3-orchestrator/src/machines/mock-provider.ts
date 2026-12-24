import type {
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
} from '../types.js';
import {
  InMemoryBudgetGate,
  type L0BudgetGate,
  type MachineProvider,
} from './provider.js';

export interface MockMachineCall {
  action:
    | 'spawn'
    | 'exec'
    | 'screenshot'
    | 'recordScreen'
    | 'getDisplayStreamUrl'
    | 'stop'
    | 'start'
    | 'destroy';
  machineId: string;
  tenantId?: string;
  timestamp: string;
  detail?: unknown;
}

export class MockMachineProvider implements MachineProvider {
  readonly driverName = 'mock';
  private seq = 1;
  readonly machines = new Map<string, MachineHandle>();
  readonly calls: MockMachineCall[] = [];
  private readonly budgetGate: L0BudgetGate;
  private sidecarUrlFactory: (machineId: string, spec: MachineSpec) => string;

  constructor(options?: {
    budgetGate?: L0BudgetGate;
    sidecarUrlFactory?: (machineId: string, spec: MachineSpec) => string;
  }) {
    this.budgetGate = options?.budgetGate ?? new InMemoryBudgetGate();
    this.sidecarUrlFactory =
      options?.sidecarUrlFactory ??
      ((machineId) => `ws://127.0.0.1:9443/mock/${machineId}`);
  }

  setSidecarUrlFactory(
    factory: (machineId: string, spec: MachineSpec) => string,
  ): void {
    this.sidecarUrlFactory = factory;
  }

  async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
    await this.budgetGate.assertCanSpawn(tenantId, spec);
    const machineId = `i-mock-${String(this.seq++).padStart(4, '0')}`;
    const handle: MachineHandle = {
      machineId,
      tenantId,
      spec: { ...spec },
      status: 'running',
      actualProvider: 'mock',
      actual_provider: 'mock',
      routingReason: 'mock_provider',
      routing_reason: 'mock_provider',
      privateIp: `10.0.1.${this.seq}`,
      sidecarWsUrl: this.sidecarUrlFactory(machineId, spec),
      createdAt: new Date().toISOString(),
    };
    this.machines.set(machineId, handle);
    this.calls.push({
      action: 'spawn',
      machineId,
      tenantId,
      timestamp: new Date().toISOString(),
      detail: spec,
    });
    return { ...handle };
  }

  async exec(
    machineId: string,
    cmd: string,
    options: ExecOptions = { session: 'shell' },
  ): Promise<ExecResult> {
    const m = this.requireMachine(machineId);
    if (m.status !== 'running') {
      throw new Error(`Machine ${machineId} is not running (status=${m.status})`);
    }
    this.calls.push({
      action: 'exec',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
      detail: { cmd, options },
    });
    return {
      exitCode: 0,
      stdout: `mock-exec(${options.session}): ${cmd}`,
      stderr: '',
      commandId: `cmd-${Date.now()}`,
    };
  }

  async screenshot(machineId: string): Promise<Buffer> {
    const m = this.requireMachine(machineId);
    this.calls.push({
      action: 'screenshot',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
    });
    // Minimal 1x1 PNG header bytes
    return Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
  }

  async recordScreen(machineId: string, seconds: number): Promise<string> {
    const m = this.requireMachine(machineId);
    const uri = `s3://exorig-artifacts/${m.tenantId}/recordings/${machineId}-${seconds}s.mp4`;
    this.calls.push({
      action: 'recordScreen',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
      detail: { seconds, uri },
    });
    return uri;
  }

  async getDisplayStreamUrl(
    machineId: string,
    options: DisplayStreamOptions = { ttlMinutes: 30 },
  ): Promise<DisplayStreamTicket> {
    const m = this.requireMachine(machineId);
    const expiresAt = new Date(
      Date.now() + options.ttlMinutes * 60_000,
    ).toISOString();
    this.calls.push({
      action: 'getDisplayStreamUrl',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
      detail: options,
    });
    return {
      machineId,
      url: `https://dcv.mock.exorig.local/session/${machineId}?ttl=${options.ttlMinutes}`,
      expiresAt,
      protocol: 'nice-dcv',
    };
  }

  async stop(machineId: string): Promise<void> {
    const m = this.requireMachine(machineId);
    m.status = 'stopped';
    this.calls.push({
      action: 'stop',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
    });
  }

  async start(machineId: string): Promise<MachineHandle> {
    const m = this.requireMachine(machineId);
    m.status = 'running';
    m.sidecarWsUrl = this.sidecarUrlFactory(machineId, m.spec);
    this.calls.push({
      action: 'start',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
    });
    return { ...m };
  }

  async destroy(machineId: string): Promise<void> {
    const m = this.requireMachine(machineId);
    m.status = 'terminated';
    this.calls.push({
      action: 'destroy',
      machineId,
      tenantId: m.tenantId,
      timestamp: new Date().toISOString(),
    });
  }

  private requireMachine(machineId: string): MachineHandle {
    const m = this.machines.get(machineId);
    if (!m) {
      throw new Error(`Unknown mock machine: ${machineId}`);
    }
    return m;
  }
}
