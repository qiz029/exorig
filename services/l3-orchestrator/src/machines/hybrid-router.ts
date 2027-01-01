import type {
  ActualMachineProvider,
  ComputeClass,
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
  MachineStatus,
} from '../types.js';
import { GpuAmiNotConfiguredError } from './aws-ec2-provider.js';
import type {
  DestroyResult,
  MachineProvider,
  SpawnHooks,
  WaitUntilReadyOptions,
} from './provider.js';

export interface HybridMachineRouterConfig {
  awsProvider?: MachineProvider;
  modalProvider?: MachineProvider;
  /** Active AWS G/VT GPU vCPU quota (env EXORIG_AWS_GPU_QUOTA_VCPUS, default 0). */
  awsGpuQuotaVcpus?: number;
  /** Maximum concurrent Modal GPU sandboxes (env EXORIG_MODAL_MAX_GPUS, default 10). */
  modalMaxConcurrentGpus?: number;
  /** Tasks with ttlMaxMinutes <= this threshold prefer fast-boot Modal sandboxes (default 20). */
  shortBurstMaxMinutes?: number;
  /** Whether an AWS Linux worker AMI is configured (env EXORIG_LINUX_AMI_ID). When false, headless Linux CPU routes to Modal. */
  awsLinuxAmiReady?: boolean;
  /** Whether an AWS Linux GPU worker AMI is configured (env EXORIG_LINUX_GPU_AMI_ID). When false, Linux GPU fails loud with GpuAmiNotConfiguredError unless provider="modal" is explicitly requested. */
  awsLinuxGpuAmiReady?: boolean;
}

export interface RoutingDecision {
  target: 'aws-ec2' | 'modal';
  reason: string;
}

interface TrackedMachine {
  machineId: string;
  provider: 'aws-ec2' | 'modal';
  spec: MachineSpec;
  active: boolean;
  gpuVcpus: number;
  isGpu: boolean;
}

const GPU_COMPUTE_VCPUS: Partial<Record<ComputeClass, number>> = {
  'gpu-l4': 4,
  'gpu-a10g': 4,
};

const AWS_CAPACITY_ERROR_PATTERNS = [
  'InsufficientInstanceCapacity',
  'VcpuLimitExceeded',
  'MaxSpotInstanceCountExceeded',
  'InstanceLimitExceeded',
  'Unsupported',
];

function isGpuSpec(spec: MachineSpec): boolean {
  return spec.compute === 'gpu-l4' || spec.compute === 'gpu-a10g';
}

function gpuVcpusForSpec(spec: MachineSpec): number {
  if (spec.compute === 'gpu-l4' && (spec.vcpu ?? 0) >= 8) {
    return 8;
  }
  return GPU_COMPUTE_VCPUS[spec.compute] ?? 0;
}

export function isAwsCapacityOrQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; message?: string };
  const text = `${e.name ?? ''} ${e.Code ?? ''} ${e.message ?? ''}`;
  return AWS_CAPACITY_ERROR_PATTERNS.some((pattern) => text.includes(pattern));
}

export class HybridMachineRouter implements MachineProvider {
  readonly driverName = 'hybrid';

  private readonly awsProvider?: MachineProvider;
  private readonly modalProvider?: MachineProvider;
  private readonly awsGpuQuotaVcpus: number;
  private readonly modalMaxConcurrentGpus: number;
  private readonly shortBurstMaxMinutes: number;
  private readonly awsLinuxAmiReady: boolean;
  private readonly awsLinuxGpuAmiReady: boolean;
  private readonly tracked = new Map<string, TrackedMachine>();

  constructor(config: HybridMachineRouterConfig) {
    if (!config.awsProvider && !config.modalProvider) {
      throw new Error(
        'HybridMachineRouter requires at least one of awsProvider or modalProvider',
      );
    }
    this.awsProvider = config.awsProvider;
    this.modalProvider = config.modalProvider;
    this.awsGpuQuotaVcpus = Math.max(0, config.awsGpuQuotaVcpus ?? 0);
    this.modalMaxConcurrentGpus = Math.max(
      1,
      config.modalMaxConcurrentGpus ?? 10,
    );
    this.shortBurstMaxMinutes = config.shortBurstMaxMinutes ?? 30;
    this.awsLinuxAmiReady = config.awsLinuxAmiReady ?? true;
    this.awsLinuxGpuAmiReady = config.awsLinuxGpuAmiReady ?? true;
  }

  getActiveAwsGpuVcpus(): number {
    let total = 0;
    for (const m of this.tracked.values()) {
      if (m.active && m.provider === 'aws-ec2' && m.isGpu) {
        total += m.gpuVcpus;
      }
    }
    return total;
  }

  getActiveModalGpus(): number {
    let total = 0;
    for (const m of this.tracked.values()) {
      if (m.active && m.provider === 'modal' && m.isGpu) {
        total += 1;
      }
    }
    return total;
  }

  /**
   * Registers a machine hydrated from persistent WorkerStore after Hub restart
   * so stop/destroy/exec/quota tracking dispatch to the exact backing provider.
   */
  registerHydratedMachine(
    machineId: string,
    provider: 'aws-ec2' | 'modal',
    isGpu: boolean,
    spec?: MachineSpec,
  ): void {
    if (!machineId) return;
    const resolvedSpec: MachineSpec = spec
      ? { ...spec }
      : {
          os: 'linux',
          compute: isGpu ? 'gpu-l4' : 'cpu-small',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 240,
        };
    this.tracked.set(machineId, {
      machineId,
      provider,
      spec: resolvedSpec,
      active: true,
      gpuVcpus: isGpu ? (gpuVcpusForSpec(resolvedSpec) || 4) : 0,
      isGpu,
    });
  }

  previewRoute(spec: MachineSpec): RoutingDecision {
    return this.decideRoute(spec);
  }

  validateSpec(spec: MachineSpec): void {
    const decision = this.decideRoute(spec);
    if (decision.target === 'aws-ec2') {
      this.awsProvider?.validateSpec?.(spec);
    }
  }

  decideRoute(spec: MachineSpec): RoutingDecision {
    const requested = spec.provider ?? 'auto';
    const isGpu = isGpuSpec(spec);
    const neededGpuVcpus = gpuVcpusForSpec(spec);

    // 1. Explicit provider override
    if (requested === 'modal') {
      if (!this.modalProvider) {
        throw new Error(
          'Explicit provider "modal" requested, but ModalMachineProvider is not configured',
        );
      }
      if (spec.os === 'windows') {
        throw new Error(
          'Explicit provider "modal" is incompatible with os="windows"',
        );
      }
      return { target: 'modal', reason: 'explicit_modal' };
    }

    // Strict fail-loud: Linux GPU in auto or aws-ec2 mode requires a configured GPU AMI
    // (never silently fall back to Modal or a non-GPU Linux AMI unless explicit provider='modal').
    const hasExplicitAmi = (spec.imageId ?? '').trim().startsWith('ami-');
    if (
      isGpu &&
      spec.os === 'linux' &&
      !this.awsLinuxGpuAmiReady &&
      !hasExplicitAmi
    ) {
      throw new GpuAmiNotConfiguredError();
    }

    if (requested === 'aws-ec2') {
      if (!this.awsProvider) {
        throw new Error(
          'Explicit provider "aws-ec2" requested, but AwsEc2MachineProvider is not configured',
        );
      }
      return { target: 'aws-ec2', reason: 'explicit_aws_ec2' };
    }

    // 2. Capability filter: Windows or virtual-gui remote desktop requires AWS EC2
    if (spec.os === 'windows') {
      if (!this.awsProvider) {
        throw new Error(
          'Windows machines require AWS EC2, but AwsEc2MachineProvider is not configured',
        );
      }
      return {
        target: 'aws-ec2',
        reason:
          spec.display === 'virtual-gui'
            ? 'windows_virtual_gui_requires_aws_ec2'
            : 'windows_requires_aws_ec2',
      };
    }

    if (
      spec.display === 'virtual-gui' &&
      this.awsProvider &&
      (!isGpu || this.awsGpuQuotaVcpus >= neededGpuVcpus)
    ) {
      return {
        target: 'aws-ec2',
        reason: 'virtual_gui_requires_aws_ec2',
      };
    }

    // 3. Fallback when only one backend is configured
    if (!this.awsProvider && this.modalProvider) {
      return { target: 'modal', reason: 'aws_unconfigured_fallback_modal' };
    }
    if (this.awsProvider && !this.modalProvider) {
      return {
        target: 'aws-ec2',
        reason: 'modal_unconfigured_fallback_aws_ec2',
      };
    }

    // Both AWS EC2 and Modal are configured for Linux compute
    const isShortBurst = spec.ttlMaxMinutes <= this.shortBurstMaxMinutes;

    if (isGpu) {
      // Zero AWS GPU quota -> immediate Modal spillover
      if (this.awsGpuQuotaVcpus === 0) {
        return {
          target: 'modal',
          reason: 'aws_gpu_quota_zero_spillover_modal',
        };
      }

      // Short burst tasks prefer Modal for instant startup when Modal has GPU headroom
      if (
        isShortBurst &&
        this.getActiveModalGpus() < this.modalMaxConcurrentGpus
      ) {
        return { target: 'modal', reason: 'short_burst_prefer_modal' };
      }

      // Long-running GPU tasks prefer AWS EC2 (cheaper + zero VPC egress) while quota permits
      if (
        this.getActiveAwsGpuVcpus() + neededGpuVcpus <=
        this.awsGpuQuotaVcpus
      ) {
        return { target: 'aws-ec2', reason: 'long_running_prefer_aws_ec2' };
      }

      // AWS GPU quota saturated -> spill over to Modal
      if (this.getActiveModalGpus() < this.modalMaxConcurrentGpus) {
        return {
          target: 'modal',
          reason: 'aws_gpu_quota_saturated_spillover_modal',
        };
      }

      // Both pools saturated -> still try AWS EC2 (or surface quota error)
      return { target: 'aws-ec2', reason: 'both_gpu_pools_at_capacity' };
    }

    // Linux headless CPU tasks: if AWS Linux AMI is not configured, keep on Modal regardless of TTL
    if (
      !this.awsLinuxAmiReady &&
      spec.os === 'linux' &&
      spec.display === 'headless'
    ) {
      return {
        target: 'modal',
        reason: 'aws_linux_ami_not_configured_use_modal',
      };
    }

    // Linux CPU tasks: when AWS Linux AMI is ready, route long-running or cpu-large tasks
    // (ttlMaxMinutes > 30, estimatedDurationMinutes >= 20, or cpu-large) to AWS EC2 (77-91% cheaper than Modal);
    // keep short bursts (<= 30m) on Modal for instant startup.
    const isLongRunningLinuxCpu =
      spec.ttlMaxMinutes > this.shortBurstMaxMinutes ||
      (spec.estimatedDurationMinutes ?? 0) >= 20 ||
      spec.compute === 'cpu-large';
    if (!isLongRunningLinuxCpu) {
      return { target: 'modal', reason: 'short_burst_prefer_modal' };
    }
    return { target: 'aws-ec2', reason: 'long_running_prefer_aws_ec2' };
  }

  async spawn(
    tenantId: string,
    spec: MachineSpec,
    hooks?: SpawnHooks,
  ): Promise<MachineHandle> {
    const defaultPricing =
      spec.os === 'windows' || spec.display === 'virtual-gui'
        ? 'on-demand'
        : 'spot';
    const normalizedSpec: MachineSpec = {
      ...spec,
      pricing:
        spec.pricing === 'spot' || spec.pricing === 'on-demand'
          ? spec.pricing
          : defaultPricing,
    };
    const decision = this.decideRoute(normalizedSpec);
    const requested = normalizedSpec.provider ?? 'auto';
    let target: 'aws-ec2' | 'modal' = decision.target;
    let reason = decision.reason;

    const wrapHooks = (
      activeTarget: 'aws-ec2' | 'modal',
      activeReason: string,
    ): SpawnHooks | undefined => {
      if (!hooks?.onAllocated) return undefined;
      return {
        onAllocated: async (partial) => {
          this.tracked.set(partial.machineId, {
            machineId: partial.machineId,
            provider: activeTarget,
            spec: { ...normalizedSpec },
            active: true,
            gpuVcpus: gpuVcpusForSpec(normalizedSpec),
            isGpu: isGpuSpec(normalizedSpec),
          });
          await hooks.onAllocated!({
            ...partial,
            actualProvider: activeTarget,
            routingReason: partial.routingReason ?? activeReason,
          });
        },
      };
    };

    let handle: MachineHandle;
    try {
      handle = await this.getDriver(target).spawn(
        tenantId,
        normalizedSpec,
        wrapHooks(target, reason),
      );
    } catch (err) {
      if (err instanceof GpuAmiNotConfiguredError) {
        throw err;
      }
      // Capacity/quota spillover from AWS EC2 -> Modal in 'auto' mode for Linux workloads
      const canSpillover =
        requested === 'auto' &&
        target === 'aws-ec2' &&
        normalizedSpec.os === 'linux' &&
        Boolean(this.modalProvider) &&
        isAwsCapacityOrQuotaError(err) &&
        (!isGpuSpec(normalizedSpec) ||
          this.getActiveModalGpus() < this.modalMaxConcurrentGpus);

      if (!canSpillover) {
        throw err;
      }

      target = 'modal';
      reason = 'aws_capacity_error_spillover_modal';
      handle = await this.modalProvider!.spawn(
        tenantId,
        normalizedSpec,
        wrapHooks(target, reason),
      );
    }

    const actualProvider: ActualMachineProvider = target;
    const finalReason =
      handle.routingReason === 'aws_ec2_spot_fallback_on_demand'
        ? handle.routingReason
        : reason;
    const stamped: MachineHandle = {
      ...handle,
      actualProvider,
      actual_provider: actualProvider,
      routingReason: finalReason,
      routing_reason: finalReason,
    };

    this.tracked.set(stamped.machineId, {
      machineId: stamped.machineId,
      provider: target,
      spec: { ...handle.spec },
      active: true,
      gpuVcpus: gpuVcpusForSpec(normalizedSpec),
      isGpu: isGpuSpec(normalizedSpec),
    });

    return stamped;
  }

  async exec(
    machineId: string,
    cmd: string,
    options?: ExecOptions,
  ): Promise<ExecResult> {
    return this.resolveDriver(machineId).exec(machineId, cmd, options);
  }

  async screenshot(machineId: string): Promise<Buffer> {
    return this.resolveDriver(machineId).screenshot(machineId);
  }

  async recordScreen(machineId: string, seconds: number): Promise<string> {
    return this.resolveDriver(machineId).recordScreen(machineId, seconds);
  }

  async getDisplayStreamUrl(
    machineId: string,
    options?: DisplayStreamOptions,
  ): Promise<DisplayStreamTicket> {
    return this.resolveDriver(machineId).getDisplayStreamUrl(
      machineId,
      options,
    );
  }

  async stop(machineId: string): Promise<void> {
    const entry = this.tracked.get(machineId);
    await this.resolveDriver(machineId).stop(machineId);
    if (entry) {
      entry.active = false;
    }
  }

  async start(machineId: string): Promise<MachineHandle> {
    const entry = this.tracked.get(machineId);
    const driver = this.resolveDriver(machineId);
    if (!driver.start) {
      throw new Error(
        `Machine provider "${driver.driverName}" does not support start()`,
      );
    }
    const handle = await driver.start(machineId);
    if (entry) {
      entry.active = true;
      if (handle.machineId !== machineId) {
        this.tracked.set(handle.machineId, {
          ...entry,
          machineId: handle.machineId,
          active: true,
        });
      }
      return {
        ...handle,
        actualProvider: entry.provider,
        actual_provider: entry.provider,
      };
    }
    return handle;
  }

  async waitUntilReady(
    machineId: string,
    options?: WaitUntilReadyOptions,
  ): Promise<MachineHandle> {
    const entry = this.tracked.get(machineId);
    const driver = this.resolveDriver(machineId);
    if (!driver.waitUntilReady) {
      throw new Error(
        `Machine provider "${driver.driverName}" does not support waitUntilReady()`,
      );
    }
    const handle = await driver.waitUntilReady(machineId, options);
    if (entry) {
      entry.active = true;
      return {
        ...handle,
        actualProvider: entry.provider,
        actual_provider: entry.provider,
      };
    }
    return handle;
  }

  async status(machineId: string): Promise<MachineStatus> {
    const driver = this.resolveDriver(machineId);
    if (driver.status) {
      return driver.status(machineId);
    }
    return 'running';
  }

  async destroy(machineId: string): Promise<void | DestroyResult> {
    const entry = this.tracked.get(machineId);
    const result = await this.resolveDriver(machineId).destroy(machineId);
    if (entry) {
      entry.active = false;
      this.tracked.delete(machineId);
    }
    return result;
  }

  private getDriver(target: 'aws-ec2' | 'modal'): MachineProvider {
    const driver = target === 'modal' ? this.modalProvider : this.awsProvider;
    if (!driver) {
      throw new Error(`Machine provider "${target}" is not configured`);
    }
    return driver;
  }

  private resolveDriver(machineId: string): MachineProvider {
    const entry = this.tracked.get(machineId);
    if (entry) {
      return this.getDriver(entry.provider);
    }
    // Fallback heuristic if machineId was created before restart
    if (machineId.startsWith('sb-') && this.modalProvider) {
      return this.modalProvider;
    }
    if (this.awsProvider) return this.awsProvider;
    if (this.modalProvider) return this.modalProvider;
    throw new Error(`Unknown machineId "${machineId}"`);
  }
}
