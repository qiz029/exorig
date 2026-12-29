import type {
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
  MachineStatus,
  RealtimeUsage,
} from '../types.js';

export class BudgetExceededError extends Error {
  readonly tenantId: string;
  readonly usage: RealtimeUsage;

  constructor(tenantId: string, usage: RealtimeUsage, reason: string) {
    super(`L0 budget gate denied spawn for tenant "${tenantId}": ${reason}`);
    this.name = 'BudgetExceededError';
    this.tenantId = tenantId;
    this.usage = usage;
  }
}

export interface L0BudgetGate {
  getUsageRealtime(tenantId: string): Promise<RealtimeUsage>;
  assertCanSpawn(tenantId: string, spec: MachineSpec): Promise<RealtimeUsage>;
}

export class InMemoryBudgetGate implements L0BudgetGate {
  private readonly usageByTenant = new Map<string, RealtimeUsage>();

  setUsage(usage: RealtimeUsage): void {
    this.usageByTenant.set(usage.tenantId, { ...usage });
  }

  async getUsageRealtime(tenantId: string): Promise<RealtimeUsage> {
    const existing = this.usageByTenant.get(tenantId);
    if (existing) {
      return { ...existing };
    }
    return {
      tenantId,
      spentUsd: 0,
      budgetUsdMonthly: 500,
      runningMachines: 0,
      maxConcurrentMachines: 10,
      quotaRemainingUsd: 500,
      hardStopTriggered: false,
    };
  }

  async assertCanSpawn(
    tenantId: string,
    _spec: MachineSpec,
  ): Promise<RealtimeUsage> {
    const usage = await this.getUsageRealtime(tenantId);
    if (usage.hardStopTriggered || usage.quotaRemainingUsd <= 0) {
      throw new BudgetExceededError(
        tenantId,
        usage,
        `monthly budget exhausted (${usage.spentUsd}/${usage.budgetUsdMonthly} USD)`,
      );
    }
    if (usage.runningMachines >= usage.maxConcurrentMachines) {
      throw new BudgetExceededError(
        tenantId,
        usage,
        `max concurrent machines reached (${usage.runningMachines}/${usage.maxConcurrentMachines})`,
      );
    }
    return usage;
  }
}

export interface AllocatedMachineInfo {
  machineId: string;
  actualProvider: 'aws-ec2' | 'modal';
  routingReason?: string;
  privateIp?: string;
  sidecarHttpUrl?: string;
  sidecarWsUrl?: string;
  sidecarAuthToken?: string;
  desktopUser?: string;
  desktopPassword?: string;
}

export interface SpawnHooks {
  onAllocated?: (partial: AllocatedMachineInfo) => Promise<void> | void;
}

export interface WaitUntilReadyOptions {
  tenantId?: string;
  spec?: MachineSpec;
  privateIp?: string;
  sidecarHttpUrl?: string;
  sidecarAuthToken?: string;
  desktopUser?: string;
  desktopPassword?: string;
}

export interface DestroyResult {
  instanceState?: string;
  verified: boolean;
  checkedVolumeIds?: string[];
  deletedVolumeIds?: string[];
}

export interface MachineProvider {
  readonly driverName: string;
  spawn(
    tenantId: string,
    spec: MachineSpec,
    hooks?: SpawnHooks,
  ): Promise<MachineHandle>;
  exec(
    machineId: string,
    cmd: string,
    options?: ExecOptions,
  ): Promise<ExecResult>;
  screenshot(machineId: string): Promise<Buffer>;
  recordScreen(machineId: string, seconds: number): Promise<string>;
  getDisplayStreamUrl(
    machineId: string,
    options?: DisplayStreamOptions,
  ): Promise<DisplayStreamTicket>;
  stop(machineId: string): Promise<void>;
  start?(machineId: string): Promise<MachineHandle>;
  destroy(machineId: string): Promise<void | DestroyResult>;
  status?(machineId: string): Promise<MachineStatus>;
  waitUntilReady?(
    machineId: string,
    options?: WaitUntilReadyOptions,
  ): Promise<MachineHandle>;
  decideRoute?(spec: MachineSpec): {
    target: 'aws-ec2' | 'modal';
    reason: string;
  };
  previewRoute?(spec: MachineSpec): {
    target: 'aws-ec2' | 'modal';
    reason: string;
  };
  validateSpec?(spec: MachineSpec): void;
  registerHydratedMachine?(
    machineId: string,
    provider: 'aws-ec2' | 'modal',
    isGpu: boolean,
    spec?: MachineSpec,
  ): void;
}
