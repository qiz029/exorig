import type {
  ActivityEvent,
  ApprovalRequest,
  ByokProviderStatus,
  CredentialProfileMetadata,
  FileLock,
  Project,
  SemanticCheckpoint,
  TenantInvite,
  TenantProfile,
  WorkerRecord,
  WorkspaceBudgetUsage,
} from '../types/exorig';

export interface WorkspaceDataset {
  budget: WorkspaceBudgetUsage;
  tenantProfile: TenantProfile;
  projects: Project[];
  invites: TenantInvite[];
  byokProviders: ByokProviderStatus[];
  credentials: CredentialProfileMetadata[];
  workers: WorkerRecord[];
  events: ActivityEvent[];
  approvals: ApprovalRequest[];
  checkpoints: SemanticCheckpoint[];
  locks: FileLock[];
}

// Live authenticated workspaces ALWAYS start clean/empty — zero fake demo data ever leaks into production!
export function createEmptyLiveDataset(tenantId: string, tenantName?: string): WorkspaceDataset {
  const period = new Date().toISOString().slice(0, 7);
  return {
    budget: {
      tenant_id: tenantId,
      tenant_name: tenantName || 'My Workspace',
      billing_period: period,
      budget_usd_monthly: 150,
      spent_usd: 0,
      projected_usd: 0,
      running_machines: 0,
      max_concurrent_machines: 4,
      warning_threshold_pct: 80,
      hard_stop_threshold_pct: 100,
      hard_stop_triggered: false,
      last_metered_at: 'just now',
      breakdown: {
        workspace_storage_usd: 0,
        cpu_machines_usd: 0,
        gpu_spot_usd: 0,
        gpu_ondemand_usd: 0,
      },
    },
    tenantProfile: {
      tenant_id: tenantId,
      name: tenantName || 'My Workspace',
      budget_usd_monthly: 150,
      max_concurrent_machines: 4,
      spent_usd: 0,
      running_machines: 0,
    },
    projects: [],
    invites: [],
    byokProviders: [
      { provider: 'anthropic', configured: false },
      { provider: 'openai', configured: false },
      { provider: 'google', configured: false },
    ],
    credentials: [],
    workers: [],
    events: [],
    approvals: [],
    checkpoints: [],
    locks: [],
  };
}

// Localhost-only interactive sandbox dataset for offline UI preview
export function createInitialDemoDataset(tenantId: string): WorkspaceDataset {
  const isSecondary = tenantId === 'tenant-beta';

  const budget: WorkspaceBudgetUsage = isSecondary
    ? {
        tenant_id: 'tenant-beta',
        tenant_name: 'Studio Beta Sandbox',
        billing_period: '2026-12',
        budget_usd_monthly: 200,
        spent_usd: 168.4,
        projected_usd: 214.0,
        running_machines: 2,
        max_concurrent_machines: 4,
        warning_threshold_pct: 80,
        hard_stop_threshold_pct: 100,
        hard_stop_triggered: false,
        last_metered_at: '12s ago',
        breakdown: {
          workspace_storage_usd: 38.2,
          cpu_machines_usd: 29.6,
          gpu_spot_usd: 54.1,
          gpu_ondemand_usd: 46.5,
        },
      }
    : {
        tenant_id: 'tenant-alpha',
        tenant_name: 'Core Engineering Alpha',
        billing_period: '2026-12',
        budget_usd_monthly: 250,
        spent_usd: 142.85,
        projected_usd: 196.4,
        running_machines: 2,
        max_concurrent_machines: 6,
        warning_threshold_pct: 80,
        hard_stop_threshold_pct: 100,
        hard_stop_triggered: false,
        last_metered_at: '8s ago',
        breakdown: {
          workspace_storage_usd: 41.0,
          cpu_machines_usd: 24.35,
          gpu_spot_usd: 48.2,
          gpu_ondemand_usd: 29.3,
        },
      };

  const projects: Project[] = [
    {
      project_id: 'prj-render-01',
      tenant_id: budget.tenant_id,
      name: 'Renderer & Assets Platform',
      slug: 'renderer-assets-platform',
      description: 'Multi-repo graphics pipeline with shared binary assets and automated visual QA.',
      default_machine_preset: 'desktop-gpu',
      default_agent: 'claude-code',
      created_at: '2026-12-02T10:00:00Z',
      updated_at: '2026-12-23T17:45:00Z',
      repos: [
        {
          repo_id: 'rep-app',
          alias: 'app',
          git_url: 'https://github.com/org/renderer-app.git',
          default_branch: 'main',
          mount_path: 'app',
          large_file_policy: 'inline',
          last_synced_at: '12m ago',
          last_synced_sha: 'a4f91c2',
        },
        {
          repo_id: 'rep-assets',
          alias: 'assets',
          git_url: 'https://github.com/org/studio-assets.git',
          default_branch: 'main',
          mount_path: 'assets',
          large_file_policy: 'manifest-pointer',
          last_synced_at: '12m ago',
          last_synced_sha: '9b2e04a',
        },
      ],
    },
    {
      project_id: 'prj-sdk-02',
      tenant_id: budget.tenant_id,
      name: 'Cloud SDK & Build Tools',
      slug: 'cloud-sdk-tools',
      description: 'Headless TypeScript and Go compiler tooling.',
      default_machine_preset: 'code-cpu',
      default_agent: 'codex',
      created_at: '2026-12-10T14:20:00Z',
      updated_at: '2026-12-23T16:10:00Z',
      repos: [
        {
          repo_id: 'rep-sdk',
          alias: 'sdk',
          git_url: 'https://github.com/org/cloud-sdk.git',
          default_branch: 'main',
          mount_path: 'sdk',
          large_file_policy: 'inline',
          last_synced_at: '1h ago',
          last_synced_sha: '7c30d81',
        },
      ],
    },
  ];

  const workers: WorkerRecord[] = [
    {
      worker_id: 'wrk-win-01',
      project_id: 'prj-render-01',
      name: 'viewport-render-01',
      tenant_id: budget.tenant_id,
      agent: 'claude-code',
      credential_id: 'cred-claude-01',
      credential_label: 'Claude Max #1',
      actual_provider: 'aws-ec2',
      routing_reason: 'windows_virtual_gui_requires_aws_ec2',
      state: 'running',
      machine_id: 'i-0a91f4c82b77d102a',
      instance_type: 'g6.2xlarge',
      hourly_rate_usd: 1.35,
      spec: {
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratch_nvme: true,
        pricing: 'spot',
        image_id: 'ami-windows-desktop-default',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'ses_7741a',
      load_session_supported: true,
      snapshot_seq: 14,
      current_task: 'Optimize framebuffer shadow pass and capture 60fps reference frames',
      uptime_minutes: 47,
      gpu_paused: false,
      desktop_available: true,
      region: 'us-east-2',
    },
    {
      worker_id: 'wrk-win-02',
      project_id: 'prj-render-01',
      name: 'visual-qa-02',
      tenant_id: budget.tenant_id,
      agent: 'antigravity',
      credential_id: 'cred-ag-01',
      credential_label: 'Antigravity Main',
      actual_provider: 'aws-ec2',
      routing_reason: 'windows_virtual_gui_requires_aws_ec2',
      state: 'awaiting_approval',
      machine_id: 'i-0e42b991d8c11a44f',
      instance_type: 'g5.2xlarge',
      hourly_rate_usd: 0,
      spec: {
        os: 'windows',
        compute: 'gpu-a10g',
        display: 'virtual-gui',
        scratch_nvme: true,
        pricing: 'on-demand',
        image_id: 'ami-windows-desktop-default',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'ses_8820c',
      load_session_supported: true,
      snapshot_seq: 9,
      current_task: 'Waiting for approval to export checkpoint cp-20261223-04 to GitHub PRs',
      uptime_minutes: 31,
      gpu_paused: true,
      desktop_available: false,
      region: 'us-east-2',
    },
    {
      worker_id: 'wrk-lin-03',
      project_id: 'prj-sdk-02',
      name: 'core-build-03',
      tenant_id: budget.tenant_id,
      agent: 'codex',
      credential_id: 'cred-codex-01',
      credential_label: 'Codex Pro #1',
      actual_provider: 'modal',
      routing_reason: 'short_burst_linux_routed_to_modal',
      state: 'running',
      machine_id: 'i-0c11a73e55f00812d',
      instance_type: 'c7i.xlarge',
      hourly_rate_usd: 0.18,
      spec: {
        os: 'linux',
        compute: 'cpu-small',
        display: 'headless',
        scratch_nvme: false,
        pricing: 'spot',
        image_id: 'ami-linux-default',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'ses_5190f',
      load_session_supported: true,
      snapshot_seq: 22,
      current_task: 'Run deterministic shader-compiler unit suite & update asset manifest',
      uptime_minutes: 64,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    },
  ];

  const events: ActivityEvent[] = [
    {
      id: 'evt-1001',
      project_id: 'prj-render-01',
      timestamp: '17:51:04',
      worker_id: 'wrk-win-01',
      worker_name: 'viewport-render-01',
      agent: 'claude-code',
      session_id: 'ses_7741a',
      kind: 'plan',
      title: 'Execution plan updated',
      plan_steps: [
        { label: 'Sync /workspace/app and /workspace/assets into fast scratch storage', status: 'done' },
        { label: 'Lock /workspace/assets/scenes/lighting_rig.glb for exclusive edit', status: 'done' },
        { label: 'Patch cascaded shadow bias & capture 1440p visual diff', status: 'active' },
        { label: 'Save checkpoint & prepare split GitHub PRs', status: 'pending' },
      ],
    },
    {
      id: 'evt-1003',
      project_id: 'prj-render-01',
      timestamp: '17:53:42',
      worker_id: 'wrk-win-01',
      worker_name: 'viewport-render-01',
      agent: 'claude-code',
      session_id: 'ses_7741a',
      kind: 'diff',
      title: 'Workspace patch proposed',
      diff_file: 'app/src/renderer/shadow_cascade.ts',
      diff_lines: [
        { type: 'context', content: 'export function computeCascadeSplits(near: number, far: number): number[] {' },
        { type: 'remove', content: '  const lambda = 0.52;' },
        { type: 'add', content: '  const lambda = 0.68; // reduces near-plane aliasing at 1440p' },
        { type: 'context', content: '  return [0.1, 0.28, 0.62, 1.0].map((t) => near + (far - near) * Math.pow(t, lambda));' },
        { type: 'context', content: '}' },
      ],
    },
  ];

  const approvals: ApprovalRequest[] = [
    {
      request_id: 'apr-4401',
      project_id: 'prj-render-01',
      worker_id: 'wrk-win-02',
      worker_name: 'visual-qa-02',
      agent: 'antigravity',
      session_id: 'ses_8820c',
      action_type: 'git_export',
      title: 'Export Checkpoint cp-20261223-04 to GitHub PRs',
      description:
        'Split modified files cleanly across app (inline) and assets (manifest-pointer) on dedicated branches exorig/cp-20261223-04 without touching main.',
      command_preview: 'export checkpoint cp-20261223-04 -> app + assets (branch: exorig/cp-20261223-04)',
      risk_level: 'high',
      requested_at: '3m ago',
      gpu_paused_since: '17:54:58 UTC',
      saved_hourly_usd: 1.55,
      status: 'pending',
    },
  ];

  const locks: FileLock[] = [
    {
      lock_id: 'lck-91a4',
      project_id: 'prj-render-01',
      path: 'assets/scenes/lighting_rig.glb',
      branch: 'wip/shadow-pass',
      worker_id: 'wrk-win-01',
      worker_name: 'viewport-render-01',
      task_id: 'tsk-884',
      ttl_seconds: 900,
      expires_at: '14m 18s remaining',
    },
  ];

  const checkpoints: SemanticCheckpoint[] = [
    {
      checkpoint_id: 'cp-20261223-04',
      project_id: 'prj-render-01',
      revision: 'r486-f9a21c',
      branch: 'wip/shadow-pass',
      task_id: 'tsk-884',
      worker_id: 'wrk-win-02',
      agent: 'antigravity',
      intent: 'Eliminate cascade seam jitter & verify 60fps desktop capture',
      summary:
        'Tuned cascade split lambda (0.52 -> 0.68), validated 1440p frame-time p99 at 11.4ms across 120 captured frames with zero visual regression artifacts.',
      test_status: 'passed',
      created_at: '12m ago',
      binary_bytes: 155_189_248,
      changed_files: 11,
      previews: [
        {
          id: 'prv-01',
          label: 'Viewport Capture · 1440p Pass A',
          kind: 'screenshot',
          resolution: '2560×1440',
          captured_at: '17:44 UTC',
          artifact_uri: 'artifacts/cp-20261223-04/viewport_a.png',
          accent: 'cyan',
          metrics: 'p99 11.4ms · 0.02% delta',
        },
        {
          id: 'prv-02',
          label: 'Perceptual Diff Heatmap',
          kind: 'diff_render',
          resolution: '2560×1440',
          captured_at: '17:45 UTC',
          artifact_uri: 'artifacts/cp-20261223-04/diff_heatmap.png',
          accent: 'emerald',
          metrics: 'SSIM 0.994 · PASS',
        },
      ],
    },
  ];

  return {
    budget,
    tenantProfile: {
      tenant_id: budget.tenant_id,
      name: budget.tenant_name,
      budget_usd_monthly: budget.budget_usd_monthly,
      max_concurrent_machines: budget.max_concurrent_machines,
      spent_usd: budget.spent_usd,
      running_machines: budget.running_machines,
      role: 'admin',
    },
    projects,
    invites: [
      {
        code: 'EXOR-INV-8K4M-29PQ',
        budget_usd_monthly: 150,
        max_concurrent_machines: 4,
        expires_at: '2026-12-30T18:00:00Z',
        created_by: 'alex.chen@exorig.dev',
        redeemed: false,
      },
    ],
    byokProviders: [
      { provider: 'anthropic', configured: true, last4: '4a9f', updated_at: '2026-12-22T14:18:00Z' },
      { provider: 'openai', configured: true, last4: '9c2e', updated_at: '2026-12-21T09:42:00Z' },
      { provider: 'google', configured: true, last4: '7b1d', updated_at: '2026-12-23T11:10:00Z' },
    ],
    credentials: [
      {
        credential_id: 'cred-claude-01',
        provider: 'anthropic',
        label: 'Claude Max #1',
        auth_mode: 'oauth_token',
        is_default: true,
        last4: '4a9f',
        updated_at: '2026-12-22T14:18:00Z',
        active_workers: 1,
        status: 'active',
      },
      {
        credential_id: 'cred-claude-02',
        provider: 'anthropic',
        label: 'Claude API Fallback',
        auth_mode: 'api_key',
        is_default: false,
        last4: '8e21',
        updated_at: '2026-12-20T09:10:00Z',
        active_workers: 0,
        status: 'active',
      },
      {
        credential_id: 'cred-codex-01',
        provider: 'openai',
        label: 'Codex Pro #1',
        auth_mode: 'auth_bundle',
        is_default: true,
        last4: '9c2e',
        updated_at: '2026-12-21T09:42:00Z',
        active_workers: 1,
        status: 'active',
      },
      {
        credential_id: 'cred-ag-01',
        provider: 'google',
        label: 'Antigravity Main',
        auth_mode: 'auth_bundle',
        is_default: true,
        last4: '7b1d',
        updated_at: '2026-12-23T11:10:00Z',
        active_workers: 1,
        status: 'active',
      },
    ],
    workers,
    events,
    approvals,
    checkpoints,
    locks,
  };
}
