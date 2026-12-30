import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/I18nContext';
import {
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  DollarSign,
  FileSearch,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  ToggleLeft,
  ToggleRight,
  Trash2,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ExoRigApiClient } from '../api/client';
import type {
  ConnectorAuditEntry,
  ConnectorAuthScheme,
  ConnectorRecord,
  ConnectorTemplate,
  ConnectorTemplateId,
  CreateConnectorInput,
  CreateRemoteMcpServerInput,
  McpAuthScheme,
  McpServerTestResult,
  McpTransport,
  Project,
  RemoteMcpServerRecord,
  UpdateConnectorInput,
  UpdateRemoteMcpServerInput,
} from '../types/exorig';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
} from '../utils/numericInput';

interface ConnectorsPanelProps {
  projects: Project[];
  apiClient?: ExoRigApiClient | null;
  onFetchTemplates: () => Promise<ConnectorTemplate[]>;
  onFetchConnectors: () => Promise<ConnectorRecord[]>;
  onCreateConnector: (input: CreateConnectorInput) => Promise<ConnectorRecord>;
  onUpdateConnector: (name: string, input: UpdateConnectorInput) => Promise<ConnectorRecord>;
  onDeleteConnector: (name: string) => Promise<void>;
  onFetchAudit: (name: string, limit?: number) => Promise<ConnectorAuditEntry[]>;
  onFetchMcpServers?: () => Promise<RemoteMcpServerRecord[]>;
  onCreateMcpServer?: (input: CreateRemoteMcpServerInput) => Promise<RemoteMcpServerRecord>;
  onUpdateMcpServer?: (
    name: string,
    input: UpdateRemoteMcpServerInput,
  ) => Promise<RemoteMcpServerRecord>;
  onDeleteMcpServer?: (name: string) => Promise<void>;
  onTestMcpServer?: (name: string) => Promise<McpServerTestResult>;
  onFetchMcpServerAudit?: (name: string, limit?: number) => Promise<ConnectorAuditEntry[]>;
}

const DEFAULT_TEMPLATES: Array<{
  template: ConnectorTemplateId;
  label: string;
  labelZh?: string;
  description: string;
  descriptionZh: string;
  default_host: string;
  allowed_hosts: string[];
  auth_scheme: ConnectorAuthScheme;
  header_name?: string;
  header_prefix?: string;
  sampleName: string;
  usage_guide: string;
}> = [
  {
    template: 'fal',
    label: 'fal.ai',
    description: 'Hosted inference, model catalog & pricing API (queue.fal.run, fal.run, api.fal.ai)',
    descriptionZh: '托管推理、模型目录与计费查询 API（queue.fal.run、fal.run、api.fal.ai）',
    default_host: 'queue.fal.run',
    allowed_hosts: ['queue.fal.run', 'fal.run', 'api.fal.ai', 'rest.alpha.fal.ai'],
    auth_scheme: 'header',
    header_name: 'Authorization',
    header_prefix: 'Key ',
    sampleName: 'fal',
    usage_guide: [
      'Never ask for or look for FAL_KEY — ExoRig injects credentials server-side via the tool proxy.',
      '',
      'Search models & schemas:',
      '  exorig tool call fal GET "/v1/models?q=flux&expand=openapi-3.0" --host api.fal.ai',
      '',
      'Check pricing & usage:',
      '  exorig tool call fal GET "/v1/models/pricing?endpoint_id=fal-ai/flux/schnell" --host api.fal.ai',
      '  exorig tool call fal GET "/v1/models/usage" --host api.fal.ai',
      '',
      'Run any model (auto-polls async queue + downloads media cleanly):',
      '  exorig tool run fal fal-ai/flux/schnell --data \'{"prompt":"Studio product photo"}\' --save-dir /tmp/fal-out',
    ].join('\n'),
  },
  {
    template: 'openai',
    label: 'OpenAI',
    description: 'OpenAI REST APIs (images, audio, embeddings, responses)',
    descriptionZh: 'OpenAI REST API（图像、音频、向量嵌入与响应接口）',
    default_host: 'api.openai.com',
    allowed_hosts: ['api.openai.com'],
    auth_scheme: 'bearer',
    sampleName: 'openai',
    usage_guide: 'List models: exorig tool call openai GET /v1/models\nCall endpoint: exorig tool call openai POST /v1/embeddings --data \'{"model":"text-embedding-3-small","input":"hello"}\'',
  },
  {
    template: 'replicate',
    label: 'Replicate',
    description: 'Hosted model predictions and batch inference API',
    descriptionZh: '托管模型预测与批量推理 API',
    default_host: 'api.replicate.com',
    allowed_hosts: ['api.replicate.com'],
    auth_scheme: 'bearer',
    sampleName: 'replicate',
    usage_guide: 'List models: exorig tool call replicate GET /v1/models\nRun prediction: exorig tool run replicate /v1/predictions --data \'{"version":"...","input":{}}\' --save-dir /tmp/rep-out',
  },
  {
    template: 'elevenlabs',
    label: 'ElevenLabs',
    description: 'Voice synthesis & audio generation API',
    descriptionZh: '语音合成与音频生成 API',
    default_host: 'api.elevenlabs.io',
    allowed_hosts: ['api.elevenlabs.io'],
    auth_scheme: 'header',
    header_name: 'xi-api-key',
    header_prefix: '',
    sampleName: 'elevenlabs',
    usage_guide: 'List voices: exorig tool call elevenlabs GET /v1/voices\nSynthesize audio: exorig tool call elevenlabs POST /v1/text-to-speech/<voice_id> --data \'{"text":"Hello"}\' --output /tmp/out.mp3',
  },
  {
    template: 'custom',
    label: 'Custom HTTP',
    labelZh: '自定义 HTTP',
    description: 'Any public HTTPS external API with allowlisted hosts & auth injection',
    descriptionZh: '支持域名白名单与服务端鉴权注入的任意公网 HTTPS 接口',
    default_host: '',
    allowed_hosts: [],
    auth_scheme: 'bearer',
    sampleName: 'my-api',
    usage_guide: 'Call endpoint via proxy: exorig tool call <name> GET /v1/health',
  },
];

function workerSnippetForConnector(conn: ConnectorRecord): string {
  if (conn.template === 'fal') {
    return `exorig tool guide ${conn.name} && exorig tool run ${conn.name} fal-ai/flux/schnell --data '{"prompt":"Studio product photo"}' --save-dir /tmp/fal-out`;
  }
  if (conn.template === 'openai') {
    return `exorig tool guide ${conn.name} && exorig tool call ${conn.name} POST /v1/embeddings --data '{"model":"text-embedding-3-small","input":"hello"}'`;
  }
  if (conn.template === 'replicate') {
    return `exorig tool guide ${conn.name} && exorig tool run ${conn.name} /v1/predictions --data '{"version":"...","input":{}}' --save-dir /tmp/out`;
  }
  if (conn.template === 'elevenlabs') {
    return `exorig tool guide ${conn.name} && exorig tool call ${conn.name} GET /v1/voices`;
  }
  return `exorig tool guide ${conn.name} && exorig tool call ${conn.name} GET /v1/health`;
}

function formatUtcShort(ts?: string): string {
  if (!ts) return '-';
  if (ts.length >= 19) return ts.slice(0, 10) + ' ' + ts.slice(11, 19) + ' UTC';
  return ts;
}

function sanitizeDecimalDraft(raw: string): string {
  let seenDot = false;
  let out = '';
  for (const ch of raw) {
    if (ch >= '0' && ch <= '9') {
      out += ch;
    } else if (ch === '.' && !seenDot) {
      seenDot = true;
      out += ch;
    }
  }
  return out;
}

function parseNonNegativeUsd(raw: string): number {
  const n = Number.parseFloat(raw.trim());
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

export const ConnectorsPanel: React.FC<ConnectorsPanelProps> = ({
  projects,
  apiClient,
  onFetchTemplates,
  onFetchConnectors,
  onCreateConnector,
  onUpdateConnector,
  onDeleteConnector,
  onFetchAudit,
  onFetchMcpServers,
  onCreateMcpServer,
  onUpdateMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
  onFetchMcpServerAudit,
}) => {
  const { isZh, tx } = useI18n();
  const txRef = useRef(tx);
  txRef.current = tx;

  const [connectors, setConnectors] = useState<ConnectorRecord[]>([]);
  const [templates, setTemplates] = useState<ConnectorTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Wave 40: External Remote MCP Servers state (all hooks declared unconditionally at top)
  const [mcpServers, setMcpServers] = useState<RemoteMcpServerRecord[]>([]);
  const [mcpLoading, setMcpLoading] = useState<boolean>(Boolean(onFetchMcpServers || apiClient));
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpBusyKey, setMcpBusyKey] = useState<string | null>(null);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [editingMcpName, setEditingMcpName] = useState<string | null>(null);
  const [mcpNameDraft, setMcpNameDraft] = useState('');
  const [mcpUrlDraft, setMcpUrlDraft] = useState('');
  const [mcpDescDraft, setMcpDescDraft] = useState('');
  const [mcpTransportDraft, setMcpTransportDraft] = useState<McpTransport>('streamable-http');
  const [mcpAuthSchemeDraft, setMcpAuthSchemeDraft] = useState<McpAuthScheme>('none');
  const [mcpSecretDraft, setMcpSecretDraft] = useState('');
  const [mcpHeaderNameDraft, setMcpHeaderNameDraft] = useState('X-API-Key');
  const [mcpHeaderPrefixDraft, setMcpHeaderPrefixDraft] = useState('');
  const [mcpQueryParamDraft, setMcpQueryParamDraft] = useState('api_key');
  const [mcpScopeAllProjects, setMcpScopeAllProjects] = useState(true);
  const [mcpSelectedProjectIds, setMcpSelectedProjectIds] = useState<string[]>([]);
  const [mcpRpmDraft, setMcpRpmDraft] = useState('60');
  const [mcpDailyLimitDraft, setMcpDailyLimitDraft] = useState('1000');
  const [mcpCostPerCallDraft, setMcpCostPerCallDraft] = useState('0');
  const [mcpEnabledDraft, setMcpEnabledDraft] = useState(true);
  const [mcpModalError, setMcpModalError] = useState<string | null>(null);
  const [mcpTestResults, setMcpTestResults] = useState<Record<string, McpServerTestResult>>({});
  const [confirmDeleteMcpName, setConfirmDeleteMcpName] = useState<string | null>(null);
  const [mcpAuditServer, setMcpAuditServer] = useState<string | null>(null);
  const [mcpAuditEntries, setMcpAuditEntries] = useState<ConnectorAuditEntry[]>([]);
  const [mcpAuditLoading, setMcpAuditLoading] = useState(false);

  // Add Connector Modal state
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState<ConnectorTemplateId>('fal');
  const [nameDraft, setNameDraft] = useState('fal');
  const [descDraft, setDescDraft] = useState('');
  const [secretDraft, setSecretDraft] = useState('');
  const [hostDraft, setHostDraft] = useState('queue.fal.run');
  const [allowedHostsDraft, setAllowedHostsDraft] = useState('queue.fal.run, fal.run, api.fal.ai, rest.alpha.fal.ai');
  const [authSchemeDraft, setAuthSchemeDraft] = useState<ConnectorAuthScheme>('header');
  const [headerNameDraft, setHeaderNameDraft] = useState('Authorization');
  const [headerPrefixDraft, setHeaderPrefixDraft] = useState('Key ');
  const [queryParamDraft, setQueryParamDraft] = useState('');
  const [guideDraft, setGuideDraft] = useState(DEFAULT_TEMPLATES[0].usage_guide);
  const [showAddGuide, setShowAddGuide] = useState(false);
  const [scopeAllProjects, setScopeAllProjects] = useState(true);
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [rpmDraft, setRpmDraft] = useState('60');
  const [dailyLimitDraft, setDailyLimitDraft] = useState('1000');
  const [costPerCallDraft, setCostPerCallDraft] = useState('0');

  // Rotate secret inline state
  const [rotatingConnector, setRotatingConnector] = useState<string | null>(null);
  const [rotateSecretDraft, setRotateSecretDraft] = useState('');

  // Inline cost edit state per connector
  const [editingCostConnector, setEditingCostConnector] = useState<string | null>(null);
  const [editCostDraft, setEditCostDraft] = useState('0');

  // Usage guide inline view/edit state per connector
  const [guideConnector, setGuideConnector] = useState<string | null>(null);
  const [editGuideDraft, setEditGuideDraft] = useState('');

  // Audit viewer modal state
  const [auditConnector, setAuditConnector] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<ConnectorAuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  const refresh = async () => {
    try {
      const [tpls, list] = await Promise.all([
        onFetchTemplates().catch(() => []),
        onFetchConnectors(),
      ]);
      setTemplates(tpls);
      setConnectors(list);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : txRef.current('Failed to load tool connectors', '加载外部工具代理失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const [tpls, list] = await Promise.all([
          onFetchTemplates().catch(() => []),
          onFetchConnectors(),
        ]);
        if (cancelled) return;
        setTemplates(tpls);
        setConnectors(list);
        setError(null);
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : txRef.current('Failed to load tool connectors', '加载外部工具代理失败'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onFetchTemplates, onFetchConnectors]);

  const onFetchMcpServersRef = useRef(onFetchMcpServers);
  onFetchMcpServersRef.current = onFetchMcpServers;
  const hasMcpSource = Boolean(onFetchMcpServers || apiClient);

  useEffect(() => {
    if (!hasMcpSource) {
      setMcpLoading(false);
      return;
    }
    let cancelled = false;
    setMcpLoading(true);
    void (async () => {
      try {
        const list = onFetchMcpServersRef.current
          ? await onFetchMcpServersRef.current()
          : await apiClient!.listRemoteMcpServers();
        if (cancelled) return;
        setMcpServers(list);
        setMcpError(null);
      } catch (err: unknown) {
        if (!cancelled) {
          setMcpError(
            err instanceof Error
              ? err.message
              : txRef.current('Failed to load external MCP servers', '加载外部 MCP 服务失败'),
          );
        }
      } finally {
        if (!cancelled) setMcpLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasMcpSource, apiClient]);

  const refreshMcpServers = async () => {
    if (!onFetchMcpServers && !apiClient) return;
    setMcpLoading(true);
    try {
      const list = onFetchMcpServers
        ? await onFetchMcpServers()
        : await apiClient!.listRemoteMcpServers();
      setMcpServers(list);
      setMcpError(null);
    } catch (err: unknown) {
      setMcpError(
        err instanceof Error
          ? err.message
          : txRef.current('Failed to load external MCP servers', '加载外部 MCP 服务失败'),
      );
    } finally {
      setMcpLoading(false);
    }
  };

  const openAddMcpModal = () => {
    setEditingMcpName(null);
    setMcpNameDraft('');
    setMcpUrlDraft('');
    setMcpDescDraft('');
    setMcpTransportDraft('streamable-http');
    setMcpAuthSchemeDraft('none');
    setMcpSecretDraft('');
    setMcpHeaderNameDraft('X-API-Key');
    setMcpHeaderPrefixDraft('');
    setMcpQueryParamDraft('api_key');
    setMcpScopeAllProjects(true);
    setMcpSelectedProjectIds([]);
    setMcpRpmDraft('60');
    setMcpDailyLimitDraft('1000');
    setMcpCostPerCallDraft('0');
    setMcpEnabledDraft(true);
    setMcpModalError(null);
    setMcpModalOpen(true);
  };

  const openEditMcpModal = (srv: RemoteMcpServerRecord) => {
    setEditingMcpName(srv.name);
    setMcpNameDraft(srv.name);
    setMcpUrlDraft(srv.endpoint_url);
    setMcpDescDraft(srv.description ?? '');
    setMcpTransportDraft(srv.transport === 'sse' ? 'sse' : 'streamable-http');
    const auth =
      srv.auth_scheme === 'bearer' ||
      srv.auth_scheme === 'header' ||
      srv.auth_scheme === 'query'
        ? srv.auth_scheme
        : 'none';
    setMcpAuthSchemeDraft(auth);
    setMcpSecretDraft('');
    setMcpHeaderNameDraft(srv.header_name || 'X-API-Key');
    setMcpHeaderPrefixDraft(srv.header_prefix || '');
    setMcpQueryParamDraft(srv.query_param || 'api_key');
    setMcpScopeAllProjects(!srv.project_ids || srv.project_ids.length === 0);
    setMcpSelectedProjectIds(srv.project_ids ?? []);
    setMcpRpmDraft(String(srv.rate_limit_rpm ?? 60));
    setMcpDailyLimitDraft(String(srv.daily_call_limit ?? 1000));
    setMcpCostPerCallDraft(String(srv.cost_per_call_usd ?? 0));
    setMcpEnabledDraft(srv.enabled);
    setMcpModalError(null);
    setMcpModalOpen(true);
  };

  const toggleMcpProjectScope = (pid: string) => {
    setMcpSelectedProjectIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid],
    );
  };

  const handleMcpModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = mcpNameDraft.trim().toLowerCase();
    const cleanUrl = mcpUrlDraft.trim();
    const cleanSecret = mcpSecretDraft.trim();

    if (!editingMcpName && !cleanName) {
      setMcpModalError(tx('MCP server name is required.', '请填写 MCP 服务名称。'));
      return;
    }
    if (!cleanUrl || !cleanUrl.startsWith('https://')) {
      setMcpModalError(
        tx('Endpoint URL must be a valid https:// URL.', '端点地址必须以 https:// 开头。'),
      );
      return;
    }
    if (!editingMcpName && mcpAuthSchemeDraft !== 'none' && !cleanSecret) {
      setMcpModalError(
        tx(
          'API secret is required for the selected auth scheme.',
          '当前鉴权方式需要填写 API 密钥。',
        ),
      );
      return;
    }
    if (mcpAuthSchemeDraft === 'header' && !mcpHeaderNameDraft.trim()) {
      setMcpModalError(tx('Header name is required.', '请填写自定义请求头名称。'));
      return;
    }
    if (mcpAuthSchemeDraft === 'query' && !mcpQueryParamDraft.trim()) {
      setMcpModalError(tx('Query parameter name is required.', '请填写查询参数名。'));
      return;
    }

    const rpmNum = Number.parseInt(mcpRpmDraft, 10);
    const dailyNum = Number.parseInt(mcpDailyLimitDraft, 10);
    const costNum = parseNonNegativeUsd(mcpCostPerCallDraft);
    const projectIds = mcpScopeAllProjects ? [] : mcpSelectedProjectIds;

    setMcpBusyKey(editingMcpName ? `edit:${editingMcpName}` : 'create');
    setMcpModalError(null);
    setMcpError(null);

    try {
      if (editingMcpName) {
        const patch: UpdateRemoteMcpServerInput = {
          endpoint_url: cleanUrl,
          transport: mcpTransportDraft,
          description: mcpDescDraft.trim(),
          auth_scheme: mcpAuthSchemeDraft,
          ...(mcpAuthSchemeDraft !== 'none' && cleanSecret ? { secret: cleanSecret } : {}),
          ...(mcpAuthSchemeDraft === 'header'
            ? {
                header_name: mcpHeaderNameDraft.trim(),
                header_prefix: mcpHeaderPrefixDraft,
              }
            : {}),
          ...(mcpAuthSchemeDraft === 'query'
            ? { query_param: mcpQueryParamDraft.trim() }
            : {}),
          project_ids: projectIds,
          rate_limit_rpm: Number.isFinite(rpmNum) && rpmNum > 0 ? rpmNum : 60,
          daily_call_limit: Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : 1000,
          cost_per_call_usd: costNum,
          enabled: mcpEnabledDraft,
        };
        const updated = onUpdateMcpServer
          ? await onUpdateMcpServer(editingMcpName, patch)
          : apiClient
            ? await apiClient.updateRemoteMcpServer(editingMcpName, patch)
            : {
                ...(mcpServers.find((s) => s.name === editingMcpName) ?? {
                  name: editingMcpName,
                  calls_today: 0,
                }),
                endpoint_url: cleanUrl,
                transport: mcpTransportDraft,
                description: mcpDescDraft.trim() || undefined,
                auth_scheme: mcpAuthSchemeDraft,
                header_name: mcpAuthSchemeDraft === 'header' ? mcpHeaderNameDraft.trim() : undefined,
                header_prefix: mcpAuthSchemeDraft === 'header' ? mcpHeaderPrefixDraft : undefined,
                query_param: mcpAuthSchemeDraft === 'query' ? mcpQueryParamDraft.trim() : undefined,
                enabled: mcpEnabledDraft,
                project_ids: projectIds,
                rate_limit_rpm: Number.isFinite(rpmNum) && rpmNum > 0 ? rpmNum : 60,
                daily_call_limit: Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : 1000,
                cost_per_call_usd: costNum,
                secret_hint:
                  mcpAuthSchemeDraft === 'none'
                    ? undefined
                    : cleanSecret
                      ? `••••${cleanSecret.slice(-4)}`
                      : mcpServers.find((s) => s.name === editingMcpName)?.secret_hint,
              };
        setMcpSecretDraft('');
        setMcpModalOpen(false);
        setEditingMcpName(null);
        setMcpServers((prev) => prev.map((s) => (s.name === updated.name ? updated : s)));
      } else {
        const payload: CreateRemoteMcpServerInput = {
          name: cleanName,
          endpoint_url: cleanUrl,
          transport: mcpTransportDraft,
          ...(mcpDescDraft.trim() ? { description: mcpDescDraft.trim() } : {}),
          auth_scheme: mcpAuthSchemeDraft,
          ...(mcpAuthSchemeDraft !== 'none' && cleanSecret ? { secret: cleanSecret } : {}),
          ...(mcpAuthSchemeDraft === 'header'
            ? {
                header_name: mcpHeaderNameDraft.trim(),
                header_prefix: mcpHeaderPrefixDraft,
              }
            : {}),
          ...(mcpAuthSchemeDraft === 'query'
            ? { query_param: mcpQueryParamDraft.trim() }
            : {}),
          project_ids: projectIds,
          rate_limit_rpm: Number.isFinite(rpmNum) && rpmNum > 0 ? rpmNum : 60,
          daily_call_limit: Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : 1000,
          ...(costNum > 0 ? { cost_per_call_usd: costNum } : {}),
          enabled: mcpEnabledDraft,
        };
        const created = onCreateMcpServer
          ? await onCreateMcpServer(payload)
          : apiClient
            ? await apiClient.createRemoteMcpServer(payload)
            : {
                name: cleanName,
                endpoint_url: cleanUrl,
                transport: mcpTransportDraft,
                description: mcpDescDraft.trim() || undefined,
                auth_scheme: mcpAuthSchemeDraft,
                header_name: mcpAuthSchemeDraft === 'header' ? mcpHeaderNameDraft.trim() : undefined,
                header_prefix: mcpAuthSchemeDraft === 'header' ? mcpHeaderPrefixDraft : undefined,
                query_param: mcpAuthSchemeDraft === 'query' ? mcpQueryParamDraft.trim() : undefined,
                enabled: mcpEnabledDraft,
                project_ids: projectIds,
                rate_limit_rpm: Number.isFinite(rpmNum) && rpmNum > 0 ? rpmNum : 60,
                daily_call_limit: Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : 1000,
                calls_today: 0,
                cost_per_call_usd: costNum > 0 ? costNum : undefined,
                secret_hint:
                  mcpAuthSchemeDraft !== 'none' && cleanSecret
                    ? `••••${cleanSecret.slice(-4)}`
                    : undefined,
                proxy_url: `/mcp-proxy/${cleanName}`,
              };
        setMcpSecretDraft('');
        setMcpModalOpen(false);
        setMcpServers((prev) => [created, ...prev.filter((s) => s.name !== created.name)]);
      }
    } catch (err: unknown) {
      setMcpModalError(
        err instanceof Error
          ? err.message
          : tx('Failed to save external MCP server', '保存外部 MCP 服务失败'),
      );
    } finally {
      setMcpBusyKey(null);
    }
  };

  const handleToggleMcpEnabled = async (srv: RemoteMcpServerRecord) => {
    setMcpBusyKey(`toggle:${srv.name}`);
    setMcpError(null);
    try {
      const updated = onUpdateMcpServer
        ? await onUpdateMcpServer(srv.name, { enabled: !srv.enabled })
        : apiClient
          ? await apiClient.updateRemoteMcpServer(srv.name, { enabled: !srv.enabled })
          : { ...srv, enabled: !srv.enabled };
      setMcpServers((prev) => prev.map((s) => (s.name === srv.name ? updated : s)));
    } catch (err: unknown) {
      setMcpError(
        err instanceof Error
          ? err.message
          : tx('Failed to update MCP server status', '更新外部 MCP 状态失败'),
      );
    } finally {
      setMcpBusyKey(null);
    }
  };

  const handleTestMcpServer = async (name: string) => {
    setMcpBusyKey(`test:${name}`);
    setMcpError(null);
    try {
      const result = onTestMcpServer
        ? await onTestMcpServer(name)
        : apiClient
          ? await apiClient.testRemoteMcpServer(name)
          : {
              ok: false,
              status: 503,
              latency_ms: 0,
              tools_count: 0,
              tool_names: [],
              error: tx(
                'Connect to a live Hub API to test remote MCP servers.',
                '请连接在线 Hub API 以测试外部 MCP 服务。',
              ),
            };
      setMcpTestResults((prev) => ({ ...prev, [name]: result }));
    } catch (err: unknown) {
      setMcpTestResults((prev) => ({
        ...prev,
        [name]: {
          ok: false,
          status: 500,
          latency_ms: 0,
          tools_count: 0,
          tool_names: [],
          error:
            err instanceof Error
              ? err.message
              : tx('Connection test failed', '连接测试失败'),
        },
      }));
    } finally {
      setMcpBusyKey(null);
    }
  };

  const handleDeleteMcpServer = async (name: string) => {
    setMcpBusyKey(`delete:${name}`);
    setMcpError(null);
    try {
      if (onDeleteMcpServer) {
        await onDeleteMcpServer(name);
      } else if (apiClient) {
        await apiClient.deleteRemoteMcpServer(name);
      }
      setMcpServers((prev) => prev.filter((s) => s.name !== name));
      setConfirmDeleteMcpName(null);
      if (mcpAuditServer === name) setMcpAuditServer(null);
      setMcpTestResults((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    } catch (err: unknown) {
      setMcpError(
        err instanceof Error
          ? err.message
          : tx('Failed to delete MCP server', '删除外部 MCP 服务失败'),
      );
    } finally {
      setMcpBusyKey(null);
    }
  };

  const handleOpenMcpAudit = async (name: string) => {
    setMcpAuditServer(name);
    setMcpAuditLoading(true);
    setMcpAuditEntries([]);
    try {
      const rows = onFetchMcpServerAudit
        ? await onFetchMcpServerAudit(name, 50)
        : apiClient
          ? await apiClient.listRemoteMcpServerAudit(name, 50)
          : [];
      setMcpAuditEntries(rows);
    } catch (err: unknown) {
      setMcpError(
        err instanceof Error
          ? err.message
          : tx('Failed to load MCP server audit log', '加载外部 MCP 审计日志失败'),
      );
    } finally {
      setMcpAuditLoading(false);
    }
  };

  const formatMcpAuthLabel = (srv: RemoteMcpServerRecord): string => {
    if (srv.auth_scheme === 'none') {
      return tx('Public · No Auth', '公开 · 无需鉴权');
    }
    const hint = srv.secret_hint || '••••';
    if (srv.auth_scheme === 'bearer') {
      return `Bearer · ${hint}`;
    }
    if (srv.auth_scheme === 'header') {
      return `${tx('Header', '请求头')}${srv.header_name ? ` (${srv.header_name})` : ''} · ${hint}`;
    }
    if (srv.auth_scheme === 'query') {
      return `${tx('Query', '查询参数')}${srv.query_param ? ` (${srv.query_param})` : ''} · ${hint}`;
    }
    return `${srv.auth_scheme} · ${hint}`;
  };

  const formatProjectScopeNames = (projectIds: string[]): string => {
    if (!projectIds || projectIds.length === 0) {
      return tx('All projects', '全部项目');
    }
    return projectIds
      .map((pid) => projects.find((p) => p.project_id === pid)?.name || pid)
      .join(', ');
  };

  const openTemplateModal = (tplId: ConnectorTemplateId) => {
    const serverTpl = templates.find((t) => (t.template || t.id) === tplId);
    const localTpl = DEFAULT_TEMPLATES.find((t) => t.template === tplId) ?? DEFAULT_TEMPLATES[0];
    setSelectedTemplate(tplId);
    setNameDraft(localTpl.sampleName);
    setDescDraft(isZh ? localTpl.descriptionZh : (serverTpl?.description ?? localTpl.description));
    setSecretDraft('');
    setHostDraft(serverTpl?.default_host ?? localTpl.default_host);
    setAllowedHostsDraft((serverTpl?.allowed_hosts ?? localTpl.allowed_hosts).join(', '));
    setAuthSchemeDraft(((serverTpl?.auth_scheme ?? localTpl.auth_scheme) as ConnectorAuthScheme) || 'bearer');
    setHeaderNameDraft(serverTpl?.header_name ?? localTpl.header_name ?? 'Authorization');
    setHeaderPrefixDraft(serverTpl?.header_prefix ?? localTpl.header_prefix ?? '');
    setQueryParamDraft(serverTpl?.query_param ?? '');
    setGuideDraft(serverTpl?.usage_guide ?? localTpl.usage_guide);
    setShowAddGuide(false);
    setScopeAllProjects(true);
    setSelectedProjectIds([]);
    setRpmDraft('60');
    setDailyLimitDraft('1000');
    setCostPerCallDraft('0');
    setError(null);
    setAddModalOpen(true);
  };

  const toggleProjectScope = (pid: string) => {
    setSelectedProjectIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid],
    );
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameDraft.trim().toLowerCase();
    const cleanSecret = secretDraft.trim();
    if (!cleanName || !cleanSecret) {
      setError(tx('Connector name and API secret are required.', '请填写连接器名称和 API 密钥。'));
      return;
    }
    const parsedHosts = allowedHostsDraft
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rpmNum = Number.parseInt(rpmDraft, 10);
    const dailyNum = Number.parseInt(dailyLimitDraft, 10);
    const costPerCallNum = parseNonNegativeUsd(costPerCallDraft);

    setBusyKey('create');
    setError(null);
    try {
      const created = await onCreateConnector({
        name: cleanName,
        template: selectedTemplate,
        ...(descDraft.trim() ? { description: descDraft.trim() } : {}),
        secret: cleanSecret,
        ...(hostDraft.trim() ? { default_host: hostDraft.trim() } : {}),
        ...(parsedHosts.length > 0 ? { allowed_hosts: parsedHosts } : {}),
        ...(selectedTemplate === 'custom'
          ? {
              auth_scheme: authSchemeDraft,
              ...(authSchemeDraft === 'header' && headerNameDraft.trim()
                ? { header_name: headerNameDraft.trim(), header_prefix: headerPrefixDraft }
                : {}),
              ...(authSchemeDraft === 'query' && queryParamDraft.trim()
                ? { query_param: queryParamDraft.trim() }
                : {}),
            }
          : {}),
        enabled: true,
        project_ids: scopeAllProjects ? [] : selectedProjectIds,
        rate_limit_rpm: Number.isFinite(rpmNum) && rpmNum > 0 ? rpmNum : 60,
        daily_call_limit: Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : 1000,
        ...(costPerCallNum > 0 ? { cost_per_call_usd: costPerCallNum } : {}),
        ...(guideDraft.trim() ? { usage_guide: guideDraft.trim() } : {}),
      });
      // Immediately clear secret from component memory
      setSecretDraft('');
      setAddModalOpen(false);
      setConnectors((prev) => [created, ...prev.filter((c) => c.name !== created.name)]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to create connector', '创建外部工具代理失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleEnabled = async (conn: ConnectorRecord) => {
    setBusyKey(`toggle:${conn.name}`);
    setError(null);
    try {
      const updated = await onUpdateConnector(conn.name, { enabled: !conn.enabled });
      setConnectors((prev) => prev.map((c) => (c.name === conn.name ? updated : c)));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to update connector state', '更新代理启用状态失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRotateSecretSubmit = async (e: React.FormEvent, name: string) => {
    e.preventDefault();
    const nextSecret = rotateSecretDraft.trim();
    if (!nextSecret) return;
    setBusyKey(`rotate:${name}`);
    setError(null);
    try {
      const updated = await onUpdateConnector(name, { secret: nextSecret });
      setRotateSecretDraft('');
      setRotatingConnector(null);
      setConnectors((prev) => prev.map((c) => (c.name === name ? updated : c)));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to rotate secret', '轮换密钥失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveCostSubmit = async (e: React.FormEvent, name: string) => {
    e.preventDefault();
    const costNum = parseNonNegativeUsd(editCostDraft);
    setBusyKey(`cost:${name}`);
    setError(null);
    try {
      const updated = await onUpdateConnector(name, { cost_per_call_usd: costNum });
      setConnectors((prev) => prev.map((c) => (c.name === name ? updated : c)));
      setEditingCostConnector(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to update connector cost', '更新单次调用成本失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveGuideSubmit = async (e: React.FormEvent, name: string) => {
    e.preventDefault();
    setBusyKey(`guide:${name}`);
    setError(null);
    try {
      const updated = await onUpdateConnector(name, { usage_guide: editGuideDraft.trim() });
      setConnectors((prev) => prev.map((c) => (c.name === name ? updated : c)));
      setGuideConnector(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to update usage guide', '更新使用指南失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteClick = async (name: string) => {
    setBusyKey(`delete:${name}`);
    setError(null);
    try {
      await onDeleteConnector(name);
      setConnectors((prev) => prev.filter((c) => c.name !== name));
      if (auditConnector === name) setAuditConnector(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to delete connector', '删除外部工具代理失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenAudit = async (name: string) => {
    setAuditConnector(name);
    setAuditLoading(true);
    setAuditEntries([]);
    try {
      const rows = await onFetchAudit(name, 50);
      setAuditEntries(rows);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to load connector audit log', '加载代理审计日志失败'));
    } finally {
      setAuditLoading(false);
    }
  };

  const copySnippet = async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // clipboard unavailable in test env
    }
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  return (
    <div data-testid="connectors-panel" className="space-y-4">
      {/* Wave 40: External Remote MCP Servers */}
      <section
        data-testid="remote-mcp-servers-section"
        className="exorig-panel rounded-lg overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <Server className="w-3.5 h-3.5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold tracking-tight text-white">
                  {tx('External MCP Servers', '外部 MCP 服务')}
                </h2>
                <span className="px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/30 font-mono text-[10px] text-cyan-300">
                  {tx(`${mcpServers.length} configured`, `已配置 ${mcpServers.length} 个`)}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {tx(
                  'Zero-leak Hub proxy for remote MCP endpoints — auto-injected into Claude Code & Codex with server-side auth',
                  '远程 MCP 服务的零泄露 Hub 代理 — 服务端注入鉴权并自动配置到 Claude Code 与 Codex',
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshMcpServers()}
              title={tx('Refresh external MCP servers', '刷新外部 MCP 服务')}
              className="p-1.5 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-slate-400 hover:text-white cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="add-mcp-server-btn"
              onClick={openAddMcpModal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {tx('Add MCP Server', '添加外部 MCP')}
            </button>
          </div>
        </div>

        <div className="p-4 space-y-3 bg-[#0B0E14]">
          {mcpError && (
            <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200 flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{mcpError}</span>
            </div>
          )}

          {mcpLoading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
              <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
              <span>{tx('Loading external MCP servers...', '正在加载外部 MCP 服务…')}</span>
            </div>
          ) : mcpServers.length === 0 ? (
            <div className="py-6 text-center space-y-1.5">
              <p className="text-xs text-slate-400">
                {tx(
                  'No external remote MCP servers registered yet. Add any HTTPS Streamable HTTP or SSE MCP server to proxy it safely to your cloud agents.',
                  '尚未配置任何外部远程 MCP 服务。添加任意 HTTPS Streamable HTTP 或 SSE MCP 服务即可安全代理给云端 Agent。',
                )}
              </p>
              <p className="text-[11px] font-mono text-slate-500">
                {tx(
                  'Auto-injected on new cloud workers · run "exorig mcp-server sync" on existing machines',
                  '新建云端机器将自动注入 · 已有机器请运行 "exorig mcp-server sync"',
                )}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {mcpServers.map((srv) => {
                const testRes = mcpTestResults[srv.name];
                const isTesting = mcpBusyKey === `test:${srv.name}`;
                const isDeleting = confirmDeleteMcpName === srv.name;
                const proxyUrl = srv.proxy_url || `/mcp-proxy/${srv.name}`;
                const transportLabel = srv.transport === 'sse' ? 'SSE' : 'Streamable HTTP';
                return (
                  <div
                    key={srv.name}
                    data-testid={`mcp-server-card-${srv.name}`}
                    className="exorig-well rounded-lg p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-semibold text-sm text-white">
                            {srv.name}
                          </span>
                          <span
                            data-testid={`mcp-server-transport-${srv.name}`}
                            className="px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.09] font-mono text-[10px] text-cyan-300"
                          >
                            {transportLabel}
                          </span>
                          <span
                            data-testid={`mcp-server-auth-${srv.name}`}
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono text-[10px] ${
                              srv.auth_scheme === 'none'
                                ? 'bg-slate-500/12 border-white/[0.1] text-slate-200'
                                : 'bg-white/[0.04] border-white/[0.08] text-slate-300'
                            }`}
                          >
                            {srv.auth_scheme === 'none' ? (
                              <Globe className="w-2.5 h-2.5 text-cyan-400" />
                            ) : (
                              <Lock className="w-2.5 h-2.5 text-emerald-400" />
                            )}
                            {formatMcpAuthLabel(srv)}
                          </span>
                          <span
                            data-testid={`mcp-server-scope-${srv.name}`}
                            className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono text-[10px] text-slate-300"
                          >
                            {formatProjectScopeNames(srv.project_ids)}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                              srv.enabled
                                ? 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300'
                                : 'bg-amber-500/12 border-amber-500/35 text-amber-300'
                            }`}
                          >
                            {srv.enabled ? tx('Enabled', '已启用') : tx('Disabled', '已停用')}
                          </span>
                          {(srv.cost_per_call_usd ?? 0) > 0 && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/35 font-mono tabular-nums text-[10px] text-cyan-200">
                              ${srv.cost_per_call_usd!.toFixed(4)}
                              {tx('/call', '/次')}
                            </span>
                          )}
                        </div>

                        {srv.description && (
                          <p className="text-xs text-slate-400">{srv.description}</p>
                        )}

                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums text-slate-400">
                          <span className="truncate max-w-full">
                            {tx('Upstream:', '上游地址：')}{' '}
                            <strong className="text-slate-200">{srv.endpoint_url}</strong>
                          </span>
                          <span>
                            {tx('Rate:', '限流：')} {srv.rate_limit_rpm} RPM
                          </span>
                          <span>
                            {tx('Today:', '今日调用：')} {srv.calls_today} /{' '}
                            {srv.daily_call_limit > 0
                              ? srv.daily_call_limit
                              : tx('unlim', '不限')}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`test-mcp-server-${srv.name}`}
                          disabled={isTesting}
                          onClick={() => void handleTestMcpServer(srv.name)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-cyan-400/35 bg-cyan-400/10 hover:bg-cyan-400/20 text-[11px] font-medium text-cyan-200 disabled:opacity-50 cursor-pointer"
                        >
                          {isTesting ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Zap className="w-3 h-3 text-cyan-300" />
                          )}
                          {isTesting
                            ? tx('Testing...', '测试中…')
                            : tx('Test & Discover Tools', '测试连接')}
                        </button>

                        <button
                          type="button"
                          data-testid={`toggle-mcp-server-${srv.name}`}
                          disabled={mcpBusyKey === `toggle:${srv.name}`}
                          onClick={() => void handleToggleMcpEnabled(srv)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 disabled:opacity-40 cursor-pointer"
                        >
                          {srv.enabled ? (
                            <ToggleRight className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <ToggleLeft className="w-3.5 h-3.5 text-amber-400" />
                          )}
                          {srv.enabled ? tx('Disable', '停用') : tx('Enable', '启用')}
                        </button>

                        <button
                          type="button"
                          data-testid={`edit-mcp-server-${srv.name}`}
                          onClick={() => openEditMcpModal(srv)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <KeyRound className="w-3 h-3 text-cyan-400" />
                          {tx('Edit / Rotate Secret', '编辑 / 轮换密钥')}
                        </button>

                        <button
                          type="button"
                          data-testid={`audit-mcp-server-${srv.name}`}
                          onClick={() => void handleOpenMcpAudit(srv.name)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <FileSearch className="w-3 h-3 text-cyan-400" />
                          {tx('Audit Log', '审计日志')}
                        </button>

                        {!isDeleting ? (
                          <button
                            type="button"
                            data-testid={`delete-mcp-server-${srv.name}`}
                            onClick={() => setConfirmDeleteMcpName(srv.name)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/20 text-[11px] text-rose-200 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            {tx('Delete', '删除')}
                          </button>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              data-testid={`confirm-delete-mcp-server-${srv.name}`}
                              disabled={mcpBusyKey === `delete:${srv.name}`}
                              onClick={() => void handleDeleteMcpServer(srv.name)}
                              className="px-2 py-1 rounded-md bg-rose-500 hover:bg-rose-400 text-slate-950 font-medium text-[11px] disabled:opacity-40 cursor-pointer"
                            >
                              {tx('Confirm Delete', '确认删除')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteMcpName(null)}
                              className="px-2 py-1 rounded-md border border-white/[0.1] text-[11px] text-slate-300 cursor-pointer"
                            >
                              {tx('Cancel', '取消')}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Inline Test & Discover Tools Result Banner */}
                    {testRes && (
                      <div
                        data-testid={`mcp-test-result-${srv.name}`}
                        className={`rounded-md border px-3.5 py-2.5 text-xs space-y-2 ${
                          testRes.ok
                            ? 'border-emerald-500/35 bg-emerald-500/[0.07] text-emerald-100'
                            : 'border-rose-500/35 bg-rose-500/[0.08] text-rose-200'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                            {testRes.ok ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                            )}
                            {testRes.ok ? (
                              <span className="font-semibold text-emerald-200">
                                {tx(
                                  `Connected · ${testRes.latency_ms}ms · ${testRes.tools_count} tools discovered`,
                                  `已连接 · ${testRes.latency_ms}ms · 发现 ${testRes.tools_count} 个工具`,
                                )}
                              </span>
                            ) : (
                              <span className="font-semibold text-rose-200">
                                {tx(
                                  `Connection failed · HTTP ${testRes.status} · ${testRes.latency_ms}ms`,
                                  `连接失败 · HTTP ${testRes.status} · ${testRes.latency_ms}ms`,
                                )}
                              </span>
                            )}
                            {testRes.server_info && (testRes.server_info.title || testRes.server_info.name) && (
                              <span className="text-slate-300">
                                · {testRes.server_info.title || testRes.server_info.name}
                                {testRes.server_info.version ? ` v${testRes.server_info.version}` : ''}
                              </span>
                            )}
                            {testRes.protocol_version && (
                              <span className="text-slate-400">
                                (MCP {testRes.protocol_version})
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            aria-label={tx('Dismiss test result', '关闭测试结果')}
                            onClick={() =>
                              setMcpTestResults((prev) => {
                                const next = { ...prev };
                                delete next[srv.name];
                                return next;
                              })
                            }
                            className="text-slate-400 hover:text-white cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        {!testRes.ok && testRes.error && (
                          <p className="text-[11px] font-mono text-rose-200/90 break-all">
                            {testRes.error}
                          </p>
                        )}

                        {testRes.ok && testRes.tool_names.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {testRes.tool_names.map((toolName) => (
                              <span
                                key={toolName}
                                className="px-2 py-0.5 rounded bg-emerald-400/10 border border-emerald-400/30 font-mono text-[10px] text-emerald-200"
                              >
                                {toolName}
                              </span>
                            ))}
                          </div>
                        )}

                        {testRes.ok && testRes.instructions_preview && (
                          <p className="text-[11px] text-slate-300/90 leading-relaxed">
                            {testRes.instructions_preview}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Zero-Leak Hub Proxy URL + Auto-injection Hint */}
                    <div className="pt-2 border-t border-white/[0.06] space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <div className="inline-flex items-center gap-2 min-w-0 font-mono text-slate-300 overflow-x-auto">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="text-slate-500 shrink-0">
                            {tx('Hub Proxy URL:', 'Hub 代理地址：')}
                          </span>
                          <code className="truncate text-cyan-200">{proxyUrl}</code>
                        </div>
                        <button
                          type="button"
                          data-testid={`copy-mcp-proxy-${srv.name}`}
                          onClick={() => void copySnippet(`mcp:${srv.name}`, proxyUrl)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-[10px] font-mono text-cyan-300 cursor-pointer shrink-0"
                        >
                          {copiedKey === `mcp:${srv.name}` ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedKey === `mcp:${srv.name}`
                            ? tx('Copied', '已复制')
                            : tx('Copy Proxy URL', '复制代理地址')}
                        </button>
                      </div>
                      <p className="text-[10px] font-mono text-slate-500">
                        {tx(
                          'Auto-injected on new cloud workers · run "exorig mcp-server sync" on existing machines',
                          '新建云端机器将自动注入 · 已有机器请运行 "exorig mcp-server sync"',
                        )}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* MCP Server Audit Log Panel */}
      {mcpAuditServer && (
        <section data-testid="mcp-audit-panel" className="exorig-panel rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FileSearch className="w-4 h-4 text-cyan-400" />
              <h3 className="text-xs font-semibold text-white">
                {tx('MCP Proxy Audit Log', '外部 MCP 代理审计日志')} ·{' '}
                <span className="font-mono text-cyan-300">{mcpAuditServer}</span>
              </h3>
            </div>
            <button
              type="button"
              aria-label={tx('Close MCP audit log', '关闭 MCP 审计日志')}
              onClick={() => setMcpAuditServer(null)}
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 overflow-x-auto">
            {mcpAuditLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
                <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
                <span>{tx('Loading MCP audit events...', '正在加载 MCP 审计记录…')}</span>
              </div>
            ) : mcpAuditEntries.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">
                {tx(
                  `No proxied MCP calls recorded for ${mcpAuditServer} yet.`,
                  `${mcpAuditServer} 暂无外部 MCP 代理调用记录。`,
                )}
              </div>
            ) : (
              <table className="w-full text-left text-xs font-mono tabular-nums">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-white/[0.07]">
                    <th className="pb-2 pr-3">{tx('Timestamp', '时间')}</th>
                    <th className="pb-2 pr-3">{tx('Caller', '调用方')}</th>
                    <th className="pb-2 pr-3">{tx('Request', '请求')}</th>
                    <th className="pb-2 pr-3">{tx('Status', '状态码')}</th>
                    <th className="pb-2 pr-3">{tx('Latency', '耗时')}</th>
                    <th className="pb-2">{tx('Blocked Reason', '拦截原因')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05] text-slate-200">
                  {mcpAuditEntries.map((row, idx) => (
                    <tr key={`${row.timestamp}-${idx}`}>
                      <td className="py-2 pr-3 text-slate-400 whitespace-nowrap">
                        {formatUtcShort(row.timestamp)}
                      </td>
                      <td className="py-2 pr-3">{row.worker_id || row.actor_id || '-'}</td>
                      <td className="py-2 pr-3 text-cyan-200">
                        {row.method} {row.host ? `https://${row.host}` : ''}
                        {row.path}
                      </td>
                      <td className="py-2 pr-3">
                        <span className={row.status >= 400 ? 'text-rose-300' : 'text-emerald-300'}>
                          {row.status}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-slate-400">{row.latency_ms}ms</td>
                      <td className="py-2 text-amber-300">{row.blocked_reason || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      {/* Header + 1-Click Template Cards */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <Wrench className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-white">
                {tx('External API Tools & Connectors', '外部工具代理与 API 连接器')}
              </h2>
              <p className="text-xs text-slate-500">
                {tx(
                  'Zero-leak vault & authenticated HTTP proxy — secrets stay server-side and never enter cloud agent machines',
                  '零泄露密钥库与鉴权 HTTP 代理 — 密钥始终留在服务端，绝不进入云端 Agent 机器',
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              title={tx('Refresh connectors', '刷新外部工具代理')}
              className="p-1.5 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-slate-400 hover:text-white cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openTemplateModal('fal')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {tx('Add Connector', '添加连接器')}
            </button>
          </div>
        </div>

        {/* 1-Click Template Cards */}
        <div className="p-4 space-y-2.5 bg-[#0B0E14]">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="font-medium text-slate-300">{tx('Quick-Add Templates', '快捷模板')}</span>
            <span className="inline-flex items-center gap-1 font-mono text-emerald-300/90">
              <ShieldCheck className="w-3.5 h-3.5" />
              {tx('Encrypted vault · Host allowlist · Auto-redacted proxy', '加密密钥库 · 域名白名单 · 响应自动脱敏代理')}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
            {DEFAULT_TEMPLATES.map((tpl) => (
              <button
                key={tpl.template}
                type="button"
                data-testid={`connector-template-${tpl.template}`}
                onClick={() => openTemplateModal(tpl.template)}
                className="p-3 rounded-lg border border-white/[0.08] bg-[#080A0F] hover:border-cyan-400/60 hover:bg-cyan-400/[0.04] text-left transition cursor-pointer space-y-1.5"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-white">
                    {isZh && tpl.labelZh ? tpl.labelZh : tpl.label}
                  </span>
                  <Plus className="w-3.5 h-3.5 text-cyan-400" />
                </div>
                <p className="text-[11px] text-slate-400 leading-snug">
                  {isZh ? tpl.descriptionZh : tpl.description}
                </p>
                {tpl.default_host && (
                  <div className="text-[10px] font-mono text-slate-500 truncate">{tpl.default_host}</div>
                )}
              </button>
            ))}
          </div>
        </div>
      </section>

      {error && (
        <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Configured Connectors */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-cyan-400" />
            <h3 className="text-xs font-semibold text-white">
              {tx('Configured Workspace Connectors', '已配置的工作区工具代理')}
            </h3>
          </div>
          <span className="text-[11px] font-mono tabular-nums text-slate-500">
            {tx(`${connectors.length} configured`, `已配置 ${connectors.length} 个`)}
          </span>
        </div>

        <div className="p-4">
          {loading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
              <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
              <span>{tx('Loading connectors...', '正在加载外部工具代理…')}</span>
            </div>
          ) : connectors.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <p className="text-xs text-slate-400">
                {tx(
                  'No external API connectors configured yet. Pick a template above (such as ',
                  '尚未配置任何外部 API 工具代理。可先在上方选择一个模板（例如 ',
                )}
                <span className="font-mono text-cyan-300">fal.ai</span>
                {tx(
                  ') to store an API key safely in the workspace vault.',
                  '），将 API 密钥安全存入工作区密钥库。',
                )}
              </p>
              <p className="text-[11px] font-mono text-slate-500">
                {tx(
                  "Cloud agents call authorized APIs via: exorig tool call <name> POST /path --data '...'",
                  "云端 Agent 可通过以下命令调用已授权 API：exorig tool call <name> POST /path --data '...'",
                )}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {connectors.map((conn) => {
                const snippet = workerSnippetForConnector(conn);
                const isRotating = rotatingConnector === conn.name;
                const isEditingCost = editingCostConnector === conn.name;
                const isEditingGuide = guideConnector === conn.name;
                const defaultTplGuide =
                  DEFAULT_TEMPLATES.find((t) => t.template === conn.template)?.usage_guide ?? '';
                return (
                  <div
                    key={conn.name}
                    data-testid={`connector-card-${conn.name}`}
                    className="exorig-well rounded-lg p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-semibold text-sm text-white">{conn.name}</span>
                          <span className="px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.09] font-mono text-[10px] text-cyan-300">
                            {conn.template}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                              conn.enabled
                                ? 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300'
                                : 'bg-amber-500/12 border-amber-500/35 text-amber-300'
                            }`}
                          >
                            {conn.enabled ? tx('Enabled', '已启用') : tx('Disabled', '已停用')}
                          </span>
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono text-[10px] text-slate-300">
                            <Lock className="w-2.5 h-2.5 text-emerald-400" />
                            {conn.secret_hint || '••••'}
                          </span>
                          {(conn.cost_per_call_usd ?? 0) > 0 && (
                            <span
                              data-testid={`connector-cost-badge-${conn.name}`}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/35 font-mono tabular-nums text-[10px] text-cyan-200"
                            >
                              ${conn.cost_per_call_usd!.toFixed(4)}{tx('/call', '/次')}
                            </span>
                          )}
                        </div>
                        {conn.description && (
                          <p className="text-xs text-slate-400">{conn.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums text-slate-400">
                          <span>{tx('Host:', '默认主机：')} <strong className="text-slate-200">{conn.default_host}</strong></span>
                          <span>{tx('Allowed:', '允许域名：')} {conn.allowed_hosts.join(', ')}</span>
                          <span>{tx('Rate:', '限流：')} {conn.rate_limit_rpm} RPM</span>
                          <span>
                            {tx('Today:', '今日调用：')} {conn.calls_today} / {conn.daily_call_limit > 0 ? conn.daily_call_limit : tx('unlim', '不限')}
                          </span>
                          <span>
                            {tx('Scope:', '作用范围：')} {conn.project_ids.length === 0 ? tx('All projects', '全部项目') : conn.project_ids.join(', ')}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busyKey === `toggle:${conn.name}`}
                          onClick={() => void handleToggleEnabled(conn)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 disabled:opacity-40 cursor-pointer"
                        >
                          {conn.enabled ? (
                            <ToggleRight className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <ToggleLeft className="w-3.5 h-3.5 text-amber-400" />
                          )}
                          {conn.enabled ? tx('Disable', '停用') : tx('Enable', '启用')}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setRotatingConnector(isRotating ? null : conn.name);
                            setRotateSecretDraft('');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <KeyRound className="w-3 h-3 text-cyan-400" />
                          {tx('Rotate Secret', '轮换密钥')}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingCost) {
                              setEditingCostConnector(null);
                            } else {
                              setEditingCostConnector(conn.name);
                              setEditCostDraft(String(conn.cost_per_call_usd ?? 0));
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <DollarSign className="w-3 h-3 text-cyan-400" />
                          {tx('Edit Cost', '编辑单价')}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingGuide) {
                              setGuideConnector(null);
                            } else {
                              setGuideConnector(conn.name);
                              setEditGuideDraft(conn.usage_guide ?? defaultTplGuide);
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <BookOpen className="w-3 h-3 text-cyan-400" />
                          {tx('Usage Guide', '使用指南')}
                        </button>

                        <button
                          type="button"
                          onClick={() => void handleOpenAudit(conn.name)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] text-slate-200 cursor-pointer"
                        >
                          <FileSearch className="w-3 h-3 text-cyan-400" />
                          {tx('Audit Log', '审计日志')}
                        </button>

                        <button
                          type="button"
                          disabled={busyKey === `delete:${conn.name}`}
                          onClick={() => void handleDeleteClick(conn.name)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/20 text-[11px] text-rose-200 disabled:opacity-40 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          {tx('Delete', '删除')}
                        </button>
                      </div>
                    </div>

                    {/* Rotate Secret Inline Form */}
                    {isRotating && (
                      <form
                        onSubmit={(e) => void handleRotateSecretSubmit(e, conn.name)}
                        className="pt-2 border-t border-white/[0.07] flex flex-wrap items-center gap-2"
                      >
                        <input
                          type="password"
                          autoComplete="new-password"
                          required
                          aria-label={tx(`New secret for ${conn.name}`, `${conn.name} 的新密钥`)}
                          value={rotateSecretDraft}
                          onChange={(e) => setRotateSecretDraft(e.target.value)}
                          placeholder={tx(
                            'Enter new API key (masked; never displayed again)',
                            '输入新的 API 密钥（保存后脱敏，不再明文展示）',
                          )}
                          className="flex-1 min-w-[220px] px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                        />
                        <button
                          type="submit"
                          disabled={busyKey === `rotate:${conn.name}` || !rotateSecretDraft.trim()}
                          className="px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs cursor-pointer"
                        >
                          {tx('Save New Secret', '保存新密钥')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRotatingConnector(null);
                            setRotateSecretDraft('');
                          }}
                          className="px-2.5 py-1.5 rounded-md border border-white/[0.1] text-xs text-slate-300 cursor-pointer"
                        >
                          {tx('Cancel', '取消')}
                        </button>
                      </form>
                    )}

                    {/* Inline Edit Cost / Call Form */}
                    {isEditingCost && (
                      <form
                        data-testid={`connector-cost-editor-${conn.name}`}
                        onSubmit={(e) => void handleSaveCostSubmit(e, conn.name)}
                        className="pt-2 border-t border-white/[0.07] flex flex-wrap items-center gap-2"
                      >
                        <label className="inline-flex items-center gap-2 text-xs text-slate-300">
                          <span>{tx('Est. cost / call (USD)', '预估单次调用成本（USD）')}</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={tx(`Est. cost / call (USD) for ${conn.name}`, `${conn.name} 的预估单次调用成本（USD）`)}
                            value={editCostDraft}
                            onChange={(e) => setEditCostDraft(sanitizeDecimalDraft(e.target.value))}
                            placeholder="0.04"
                            className="w-28 px-2.5 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-xs text-white focus:outline-none focus:border-cyan-400/70"
                          />
                        </label>
                        <button
                          type="submit"
                          disabled={busyKey === `cost:${conn.name}`}
                          className="px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs cursor-pointer"
                        >
                          {tx('Save Cost', '保存单价')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingCostConnector(null)}
                          className="px-2.5 py-1.5 rounded-md border border-white/[0.1] text-xs text-slate-300 cursor-pointer"
                        >
                          {tx('Cancel', '取消')}
                        </button>
                      </form>
                    )}

                    {/* Expandable / Editable Usage Guide */}
                    {isEditingGuide && (
                      <form
                        data-testid={`connector-guide-editor-${conn.name}`}
                        onSubmit={(e) => void handleSaveGuideSubmit(e, conn.name)}
                        className="pt-2 border-t border-white/[0.07] space-y-2"
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-300 font-medium">
                            {tx('Agent Usage Guide (served by ', 'Agent 使用指南（通过 ')}
                            <code className="font-mono text-cyan-300">exorig tool guide {conn.name}</code>
                            {tx(')', ' 获取）')}
                          </span>
                          <span className="text-slate-500">{tx('Never include secrets', '切勿包含任何密钥')}</span>
                        </div>
                        <textarea
                          rows={5}
                          aria-label={tx(`Usage guide for ${conn.name}`, `${conn.name} 的使用指南`)}
                          value={editGuideDraft}
                          onChange={(e) => setEditGuideDraft(e.target.value)}
                          className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-[11px] text-slate-100 focus:outline-none focus:border-cyan-400/70"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setGuideConnector(null)}
                            className="px-2.5 py-1 rounded-md border border-white/[0.1] text-xs text-slate-300 cursor-pointer"
                          >
                            {tx('Cancel', '取消')}
                          </button>
                          <button
                            type="submit"
                            disabled={busyKey === `guide:${conn.name}`}
                            className="px-3 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs cursor-pointer"
                          >
                            {tx('Save Guide', '保存指南')}
                          </button>
                        </div>
                      </form>
                    )}

                    {/* Copyable Worker Command Snippet */}
                    <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="inline-flex items-center gap-2 min-w-0 font-mono text-slate-300 overflow-x-auto">
                        <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        <code className="truncate">{snippet}</code>
                      </div>
                      <button
                        type="button"
                        onClick={() => void copySnippet(conn.name, snippet)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-[10px] font-mono text-cyan-300 cursor-pointer shrink-0"
                      >
                        {copiedKey === conn.name ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        {copiedKey === conn.name ? tx('Copied', '已复制') : tx('Copy Command', '复制命令')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Audit Log Panel */}
      {auditConnector && (
        <section data-testid="connector-audit-panel" className="exorig-panel rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FileSearch className="w-4 h-4 text-cyan-400" />
              <h3 className="text-xs font-semibold text-white">
                {tx('Proxy Audit Log', '代理审计日志')} · <span className="font-mono text-cyan-300">{auditConnector}</span>
              </h3>
            </div>
            <button
              type="button"
              aria-label={tx('Close audit log', '关闭审计日志')}
              onClick={() => setAuditConnector(null)}
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 overflow-x-auto">
            {auditLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
                <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
                <span>{tx('Loading audit events...', '正在加载审计记录…')}</span>
              </div>
            ) : auditEntries.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">
                {tx(
                  `No proxied calls recorded for ${auditConnector} yet.`,
                  `${auditConnector} 暂无代理调用记录。`,
                )}
              </div>
            ) : (
              <table className="w-full text-left text-xs font-mono tabular-nums">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-white/[0.07]">
                    <th className="pb-2 pr-3">{tx('Timestamp', '时间')}</th>
                    <th className="pb-2 pr-3">{tx('Caller', '调用方')}</th>
                    <th className="pb-2 pr-3">{tx('Request', '请求')}</th>
                    <th className="pb-2 pr-3">{tx('Status', '状态码')}</th>
                    <th className="pb-2 pr-3">{tx('Latency', '耗时')}</th>
                    <th className="pb-2">{tx('Blocked Reason', '拦截原因')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05] text-slate-200">
                  {auditEntries.map((row, idx) => (
                    <tr key={`${row.timestamp}-${idx}`}>
                      <td className="py-2 pr-3 text-slate-400 whitespace-nowrap">{formatUtcShort(row.timestamp)}</td>
                      <td className="py-2 pr-3">{row.worker_id || row.actor_id || '-'}</td>
                      <td className="py-2 pr-3 text-cyan-200">
                        {row.method} https://{row.host}{row.path}
                      </td>
                      <td className="py-2 pr-3">
                        <span className={row.status >= 400 ? 'text-rose-300' : 'text-emerald-300'}>
                          {row.status}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-slate-400">{row.latency_ms}ms</td>
                      <td className="py-2 text-amber-300">{row.blocked_reason || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      {/* Add Connector Modal */}
      {addModalOpen && (
        <div
          data-testid="connector-add-modal"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
          onClick={() => setAddModalOpen(false)}
        >
          <div
            className="w-full max-w-lg exorig-modal rounded-lg overflow-hidden my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <h3 className="text-sm font-semibold text-white">
                {tx(`Add External API Connector (${selectedTemplate})`, `添加外部工具代理（${selectedTemplate}）`)}
              </h3>
              <button
                type="button"
                aria-label={tx('Close add connector modal', '关闭添加连接器弹窗')}
                onClick={() => setAddModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateSubmit(e)} className="p-5 space-y-3.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Connector Name', '连接器名称')}</span>
                  <input
                    type="text"
                    required
                    aria-label={tx('Connector Name', '连接器名称')}
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    placeholder="fal"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Template', '模板')}</span>
                  <select
                    aria-label={tx('Connector Template', '连接器模板')}
                    value={selectedTemplate}
                    onChange={(e) => openTemplateModal(e.target.value as ConnectorTemplateId)}
                    className="w-full px-2.5 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                  >
                    {DEFAULT_TEMPLATES.map((t) => (
                      <option key={t.template} value={t.template}>
                        {isZh && t.labelZh ? t.labelZh : t.label} ({t.template})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">{tx('API Key / Secret', 'API 密钥 / Secret')}</span>
                <input
                  type="password"
                  required
                  autoComplete="new-password"
                  aria-label={tx('API Secret', 'API 密钥')}
                  value={secretDraft}
                  onChange={(e) => setSecretDraft(e.target.value)}
                  placeholder={tx(
                    'Stored encrypted in vault — never shown again after saving',
                    '加密存入密钥库 — 保存后不再明文显示',
                  )}
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
                <span className="text-[10px] text-emerald-300/85 block">
                  {tx(
                    'Only the last 4 characters are kept as a hint. Cloud agents never receive this secret.',
                    '仅保留末尾 4 位作为提示，云端 Agent 永远无法读取该密钥。',
                  )}
                </span>
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">{tx('Description (optional)', '描述（可选）')}</span>
                <input
                  type="text"
                  aria-label={tx('Connector Description', '连接器描述')}
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                  placeholder={tx('Purpose of this API connector', '说明该 API 连接器的用途')}
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              {selectedTemplate === 'custom' && (
                <div className="exorig-well rounded-md p-3 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-slate-300">{tx('Default HTTPS Host', '默认 HTTPS 域名')}</span>
                      <input
                        type="text"
                        required
                        aria-label={tx('Default HTTPS Host', '默认 HTTPS 域名')}
                        value={hostDraft}
                        onChange={(e) => setHostDraft(e.target.value)}
                        placeholder="api.example.com"
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-slate-300">{tx('Auth Scheme', '鉴权方式')}</span>
                      <select
                        aria-label={tx('Auth Scheme', '鉴权方式')}
                        value={authSchemeDraft}
                        onChange={(e) => setAuthSchemeDraft(e.target.value as ConnectorAuthScheme)}
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      >
                        <option value="bearer">{tx('Bearer Token', 'Bearer Token')}</option>
                        <option value="header">{tx('Custom Header', '自定义请求头')}</option>
                        <option value="basic">{tx('HTTP Basic', 'HTTP Basic 认证')}</option>
                        <option value="query">{tx('Query Parameter', 'URL 查询参数')}</option>
                      </select>
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-slate-300">{tx('Allowed HTTPS Hosts (comma-separated)', '允许的 HTTPS 域名（逗号分隔）')}</span>
                    <input
                      type="text"
                      aria-label={tx('Allowed HTTPS Hosts', '允许的 HTTPS 域名')}
                      value={allowedHostsDraft}
                      onChange={(e) => setAllowedHostsDraft(e.target.value)}
                      placeholder="api.example.com, cdn.example.com"
                      className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                    />
                  </label>

                  {authSchemeDraft === 'header' && (
                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="block space-y-1">
                        <span className="text-slate-300">{tx('Header Name', '请求头名称')}</span>
                        <input
                          type="text"
                          aria-label={tx('Header Name', '请求头名称')}
                          value={headerNameDraft}
                          onChange={(e) => setHeaderNameDraft(e.target.value)}
                          placeholder="X-API-Key"
                          className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-slate-300">{tx('Header Prefix', '请求头前缀')}</span>
                        <input
                          type="text"
                          aria-label={tx('Header Prefix', '请求头前缀')}
                          value={headerPrefixDraft}
                          onChange={(e) => setHeaderPrefixDraft(e.target.value)}
                          placeholder="Key "
                          className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        />
                      </label>
                    </div>
                  )}

                  {authSchemeDraft === 'query' && (
                    <label className="block space-y-1">
                      <span className="text-slate-300">{tx('Query Parameter Name', '查询参数名')}</span>
                      <input
                        type="text"
                        aria-label={tx('Query Parameter', '查询参数')}
                        value={queryParamDraft}
                        onChange={(e) => setQueryParamDraft(e.target.value)}
                        placeholder="api_key"
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                    </label>
                  )}
                </div>
              )}

              {/* Rate Limits & Cost per Call (text + numeric/decimal inputMode) */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Rate Limit (RPM)', '频率限制（RPM）')}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    aria-label={tx('Rate Limit (RPM)', '频率限制（RPM）')}
                    value={rpmDraft}
                    onChange={(e) => setRpmDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setRpmDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 6000))}
                    placeholder="60"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Daily Call Limit', '每日调用上限')}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    aria-label={tx('Daily Call Limit', '每日调用上限')}
                    value={dailyLimitDraft}
                    onChange={(e) => setDailyLimitDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setDailyLimitDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100000))}
                    placeholder="1000"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Est. cost / call (USD)', '预估单次成本（USD）')}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label={tx('Est. cost / call (USD)', '预估单次成本（USD）')}
                    value={costPerCallDraft}
                    onChange={(e) => setCostPerCallDraft(sanitizeDecimalDraft(e.target.value))}
                    placeholder="0.04"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>
              </div>

              {/* Project Scope Picker */}
              <div className="exorig-well rounded-md p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-slate-300 font-medium">{tx('Project Access Scope', '项目访问范围')}</span>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={scopeAllProjects}
                      onChange={(e) => setScopeAllProjects(e.target.checked)}
                      className="rounded border-white/[0.15] bg-[#080A0F]"
                    />
                    {tx('All workspace projects', '工作区全部项目')}
                  </label>
                </div>

                {!scopeAllProjects && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {projects.length === 0 ? (
                      <span className="text-[11px] text-slate-500">{tx('No projects created yet.', '尚未创建任何项目。')}</span>
                    ) : (
                      projects.map((p) => {
                        const checked = selectedProjectIds.includes(p.project_id);
                        return (
                          <label
                            key={p.project_id}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-[11px] cursor-pointer ${
                              checked
                                ? 'bg-cyan-400/10 border-cyan-400/50 text-cyan-200'
                                : 'bg-[#080A0F] border-white/[0.08] text-slate-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleProjectScope(p.project_id)}
                              className="rounded border-white/[0.15]"
                            />
                            {p.name}
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* Expandable Agent Usage Guide */}
              <div className="exorig-well rounded-md p-3 space-y-2">
                <button
                  type="button"
                  onClick={() => setShowAddGuide((v) => !v)}
                  className="w-full flex items-center justify-between text-[11px] text-slate-300 hover:text-white cursor-pointer"
                >
                  <span className="font-medium">{tx('Agent Usage Guide (pre-filled from template)', 'Agent 使用指南（已按模板预填）')}</span>
                  <span className="font-mono text-cyan-400">{showAddGuide ? tx('Hide', '收起') : tx('Customize', '自定义')}</span>
                </button>
                {showAddGuide && (
                  <textarea
                    rows={5}
                    aria-label={tx('Connector Usage Guide', '连接器使用指南')}
                    value={guideDraft}
                    onChange={(e) => setGuideDraft(e.target.value)}
                    placeholder={tx(
                      'Concise instructions for cloud agents (model search, pricing, invocation examples — never include secrets)',
                      '面向云端 Agent 的简明调用说明（模型查询、计费、调用示例 — 切勿包含密钥）',
                    )}
                    className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-[11px] text-slate-100 focus:outline-none focus:border-cyan-400/70"
                  />
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] text-slate-300 cursor-pointer"
                >
                  {tx('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  disabled={busyKey === 'create' || !nameDraft.trim() || !secretDraft.trim()}
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                >
                  {busyKey === 'create' ? tx('Saving...', '保存中…') : tx('Save Connector', '保存连接器')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add / Edit External Remote MCP Server Modal */}
      {mcpModalOpen && (
        <div
          data-testid="add-mcp-server-modal"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
          onClick={() => setMcpModalOpen(false)}
        >
          <div
            className="w-full max-w-lg exorig-modal rounded-lg overflow-hidden my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <h3 className="text-sm font-semibold text-white">
                {editingMcpName
                  ? tx(
                      `Edit External MCP Server (${editingMcpName})`,
                      `编辑外部 MCP 服务（${editingMcpName}）`,
                    )
                  : tx('Add External MCP Server', '添加外部 MCP 服务')}
              </h3>
              <button
                type="button"
                aria-label={tx('Close MCP server modal', '关闭外部 MCP 弹窗')}
                onClick={() => setMcpModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleMcpModalSubmit(e)} className="p-5 space-y-3.5 text-xs">
              {mcpModalError && (
                <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-200 flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{mcpModalError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Server Name', '服务名称')}
                  </span>
                  <input
                    type="text"
                    required
                    disabled={Boolean(editingMcpName)}
                    data-testid="mcp-server-name-input"
                    aria-label={tx('MCP Server Name', 'MCP 服务名称')}
                    value={mcpNameDraft}
                    onChange={(e) => setMcpNameDraft(e.target.value)}
                    placeholder="my-mcp-server"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 disabled:opacity-60 focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Transport', '传输协议')}
                  </span>
                  <select
                    data-testid="mcp-server-transport-select"
                    aria-label={tx('MCP Transport', 'MCP 传输协议')}
                    value={mcpTransportDraft}
                    onChange={(e) => setMcpTransportDraft(e.target.value as McpTransport)}
                    className="w-full px-2.5 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                  >
                    <option value="streamable-http">Streamable HTTP</option>
                    <option value="sse">SSE</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">
                  {tx('Endpoint HTTPS URL', 'HTTPS 端点地址')}
                </span>
                <input
                  type="text"
                  required
                  data-testid="mcp-server-url-input"
                  aria-label={tx('Endpoint HTTPS URL', 'HTTPS 端点地址')}
                  value={mcpUrlDraft}
                  onChange={(e) => setMcpUrlDraft(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">
                  {tx('Description (optional)', '描述（可选）')}
                </span>
                <input
                  type="text"
                  data-testid="mcp-server-description-input"
                  aria-label={tx('MCP Server Description', 'MCP 服务描述')}
                  value={mcpDescDraft}
                  onChange={(e) => setMcpDescDraft(e.target.value)}
                  placeholder={tx(
                    'Tools or documentation exposed by this MCP server',
                    '说明该外部 MCP 服务提供的工具或文档能力',
                  )}
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <div className="exorig-well rounded-md p-3 space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Authentication Scheme', '鉴权方式')}
                  </span>
                  <select
                    data-testid="mcp-server-auth-scheme-select"
                    aria-label={tx('MCP Auth Scheme', 'MCP 鉴权方式')}
                    value={mcpAuthSchemeDraft}
                    onChange={(e) => setMcpAuthSchemeDraft(e.target.value as McpAuthScheme)}
                    className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                  >
                    <option value="none">{tx('None (Public)', '无鉴权（公开）')}</option>
                    <option value="bearer">{tx('Bearer Token', 'Bearer Token')}</option>
                    <option value="header">{tx('Custom Header', '自定义请求头')}</option>
                    <option value="query">{tx('Query Parameter', 'URL 查询参数')}</option>
                  </select>
                </label>

                {mcpAuthSchemeDraft !== 'none' && (
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">
                      {editingMcpName
                        ? tx('Rotate Secret (leave blank to keep current)', '轮换密钥（留空保留现有密钥）')
                        : tx('API Secret / Token', 'API 密钥 / Token')}
                    </span>
                    <input
                      type="password"
                      required={!editingMcpName}
                      autoComplete="new-password"
                      data-testid="mcp-server-secret-input"
                      aria-label={tx('MCP Secret', 'MCP 密钥')}
                      value={mcpSecretDraft}
                      onChange={(e) => setMcpSecretDraft(e.target.value)}
                      placeholder={
                        editingMcpName
                          ? tx('Enter new secret to rotate', '输入新密钥以轮换')
                          : tx(
                              'Stored encrypted in Hub vault — never sent to cloud machines',
                              '加密存入 Hub 密钥库 — 绝不下发至云端机器',
                            )
                      }
                      className="w-full px-3 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                )}

                {mcpAuthSchemeDraft === 'header' && (
                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-slate-300">{tx('Header Name', '请求头名称')}</span>
                      <input
                        type="text"
                        required
                        data-testid="mcp-server-header-name-input"
                        aria-label={tx('MCP Header Name', 'MCP 请求头名称')}
                        value={mcpHeaderNameDraft}
                        onChange={(e) => setMcpHeaderNameDraft(e.target.value)}
                        placeholder="X-API-Key"
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-slate-300">{tx('Header Prefix', '请求头前缀')}</span>
                      <input
                        type="text"
                        data-testid="mcp-server-header-prefix-input"
                        aria-label={tx('MCP Header Prefix', 'MCP 请求头前缀')}
                        value={mcpHeaderPrefixDraft}
                        onChange={(e) => setMcpHeaderPrefixDraft(e.target.value)}
                        placeholder="Token "
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                    </label>
                  </div>
                )}

                {mcpAuthSchemeDraft === 'query' && (
                  <label className="block space-y-1">
                    <span className="text-slate-300">
                      {tx('Query Parameter Name', '查询参数名')}
                    </span>
                    <input
                      type="text"
                      required
                      data-testid="mcp-server-query-param-input"
                      aria-label={tx('MCP Query Parameter', 'MCP 查询参数名')}
                      value={mcpQueryParamDraft}
                      onChange={(e) => setMcpQueryParamDraft(e.target.value)}
                      placeholder="api_key"
                      className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                    />
                  </label>
                )}
              </div>

              {/* Rate Limits & Cost per Call (validated text inputs with numeric/decimal inputMode) */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Rate Limit (RPM)', '频率限制（RPM）')}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    data-testid="mcp-server-rpm-input"
                    aria-label={tx('MCP Rate Limit (RPM)', 'MCP 频率限制（RPM）')}
                    value={mcpRpmDraft}
                    onChange={(e) => setMcpRpmDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() =>
                      setMcpRpmDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 6000))
                    }
                    placeholder="60"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Daily Call Limit', '每日调用上限')}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    data-testid="mcp-server-daily-limit-input"
                    aria-label={tx('MCP Daily Call Limit', 'MCP 每日调用上限')}
                    value={mcpDailyLimitDraft}
                    onChange={(e) => setMcpDailyLimitDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() =>
                      setMcpDailyLimitDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100000))
                    }
                    placeholder="1000"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">
                    {tx('Est. cost / call (USD)', '预估单次成本（USD）')}
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid="mcp-server-cost-input"
                    aria-label={tx('MCP Est. cost / call (USD)', 'MCP 预估单次成本（USD）')}
                    value={mcpCostPerCallDraft}
                    onChange={(e) => setMcpCostPerCallDraft(sanitizeDecimalDraft(e.target.value))}
                    placeholder="0"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>
              </div>

              {/* Project Scope Picker */}
              <div className="exorig-well rounded-md p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-slate-300 font-medium">
                    {tx('Project Access Scope', '项目访问范围')}
                  </span>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mcpScopeAllProjects}
                      onChange={(e) => setMcpScopeAllProjects(e.target.checked)}
                      className="rounded border-white/[0.15] bg-[#080A0F]"
                    />
                    {tx('All workspace projects', '工作区全部项目')}
                  </label>
                </div>

                {!mcpScopeAllProjects && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {projects.length === 0 ? (
                      <span className="text-[11px] text-slate-500">
                        {tx('No projects created yet.', '尚未创建任何项目。')}
                      </span>
                    ) : (
                      projects.map((p) => {
                        const checked = mcpSelectedProjectIds.includes(p.project_id);
                        return (
                          <label
                            key={p.project_id}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-[11px] cursor-pointer ${
                              checked
                                ? 'bg-cyan-400/10 border-cyan-400/50 text-cyan-200'
                                : 'bg-[#080A0F] border-white/[0.08] text-slate-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleMcpProjectScope(p.project_id)}
                              className="rounded border-white/[0.15]"
                            />
                            {p.name}
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={mcpEnabledDraft}
                  onChange={(e) => setMcpEnabledDraft(e.target.checked)}
                  className="rounded border-white/[0.15] bg-[#080A0F]"
                />
                {tx('Enabled (auto-inject into cloud workers)', '启用（自动注入到云端机器）')}
              </label>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setMcpModalOpen(false)}
                  className="px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] text-slate-300 cursor-pointer"
                >
                  {tx('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  data-testid="mcp-server-submit-btn"
                  disabled={
                    Boolean(mcpBusyKey) ||
                    (!editingMcpName && !mcpNameDraft.trim()) ||
                    !mcpUrlDraft.trim() ||
                    (!editingMcpName && mcpAuthSchemeDraft !== 'none' && !mcpSecretDraft.trim())
                  }
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                >
                  {mcpBusyKey
                    ? tx('Saving...', '保存中…')
                    : editingMcpName
                      ? tx('Save Changes', '保存修改')
                      : tx('Save MCP Server', '保存外部 MCP')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
