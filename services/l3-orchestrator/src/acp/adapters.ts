import type { AgentProfileId } from '../types.js';

export interface AcpAdapterProfile {
  id: AgentProfileId;
  displayName: string;
  adapterCommand: string;
  defaultArgs: string[];
  stateDirRelative: string;
  supportsLoadSessionByDefault: boolean;
  requiredEnvKeys: string[];
  optionalEnvKeys?: string[];
}

const DEFAULT_PROFILES: AcpAdapterProfile[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    adapterCommand: 'claude-agent-acp',
    defaultArgs: ['--stdio'],
    stateDirRelative: '.claude',
    supportsLoadSessionByDefault: true,
    requiredEnvKeys: ['ANTHROPIC_API_KEY'],
    optionalEnvKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'],
  },
  {
    id: 'codex',
    displayName: 'Codex',
    adapterCommand: 'codex-acp',
    defaultArgs: ['--stdio'],
    stateDirRelative: '.codex',
    supportsLoadSessionByDefault: true,
    requiredEnvKeys: ['OPENAI_API_KEY'],
    optionalEnvKeys: ['OPENAI_BASE_URL', 'CODEX_MODEL'],
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    adapterCommand: 'antigravity-acp',
    defaultArgs: ['--stdio'],
    stateDirRelative: '.gemini',
    supportsLoadSessionByDefault: true,
    requiredEnvKeys: ['GEMINI_API_KEY'],
    optionalEnvKeys: ['GOOGLE_API_KEY', 'ANTIGRAVITY_MODEL'],
  },
];

export class AdapterRegistry {
  private readonly profiles = new Map<AgentProfileId, AcpAdapterProfile>();

  constructor(initialProfiles: AcpAdapterProfile[] = DEFAULT_PROFILES) {
    for (const profile of initialProfiles) {
      this.profiles.set(profile.id, { ...profile, defaultArgs: [...profile.defaultArgs] });
    }
  }

  get(id: AgentProfileId): AcpAdapterProfile {
    const profile = this.profiles.get(id);
    if (!profile) {
      throw new Error(`Unknown ACP adapter profile: ${id}`);
    }
    return profile;
  }

  has(id: string): id is AgentProfileId {
    return this.profiles.has(id as AgentProfileId);
  }

  list(): AcpAdapterProfile[] {
    return Array.from(this.profiles.values());
  }

  register(profile: AcpAdapterProfile): void {
    this.profiles.set(profile.id, {
      ...profile,
      defaultArgs: [...profile.defaultArgs],
    });
  }

  selectByokEnv(
    id: AgentProfileId,
    tenantSecrets: Record<string, string>,
  ): Record<string, string> {
    const profile = this.get(id);
    const allowed = new Set([
      ...profile.requiredEnvKeys,
      ...(profile.optionalEnvKeys ?? []),
    ]);
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(tenantSecrets)) {
      if (allowed.has(k) && v.length > 0) {
        filtered[k] = v;
      }
    }
    return filtered;
  }
}

export const defaultAdapterRegistry = new AdapterRegistry();
