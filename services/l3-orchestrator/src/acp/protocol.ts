import type { AgentProfileId } from '../types.js';

export const JSONRPC_VERSION = '2.0' as const;

export type JsonRpcId = string | number;

export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  method: string;
  params?: TParams;
}

export interface JsonRpcNotification<TParams = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  method: string;
  params?: TParams;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse<TResult = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  result?: TResult;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

// ACP Protocol Methods
export const ACP_METHODS = {
  INITIALIZE: 'initialize',
  SESSION_NEW: 'session/new',
  SESSION_LOAD: 'session/load',
  SESSION_PROMPT: 'session/prompt',
  SESSION_UPDATE: 'session/update',
  SESSION_REQUEST_PERMISSION: 'session/request_permission',
  SESSION_CANCEL: 'session/cancel',
} as const;

export interface AcpInitializeParams {
  protocolVersion: number;
  clientInfo: {
    name: string;
    version: string;
  };
  clientCapabilities?: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean };
    terminal?: boolean;
  };
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: {
    name: string;
    version?: string;
  };
  agentCapabilities: AcpAgentCapabilities;
}

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Array<{ name: string; value: string }>;
}

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: McpServerConfig[];
  profile?: AgentProfileId;
  model?: string;
  effort?: string;
  metadata?: Record<string, unknown>;
}

export interface AcpSessionNewResult {
  sessionId: string;
}

export interface AcpSessionLoadParams {
  sessionId: string;
  cwd: string;
  mcpServers: McpServerConfig[];
  profile?: AgentProfileId;
  model?: string;
  effort?: string;
}

export interface AcpSessionLoadResult {
  sessionId: string;
  loaded: boolean;
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'resource'; uri: string; mimeType?: string; text?: string };

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
  profile?: AgentProfileId;
  model?: string;
  effort?: string;
}

export interface AcpSessionPromptResult {
  stopReason:
    | 'end_turn'
    | 'max_tokens'
    | 'max_turn_requests'
    | 'refusal'
    | 'cancelled'
    | 'error';
  exitCode?: number;
}

export type AcpSessionUpdateKind =
  | 'agent_thought_chunk'
  | 'agent_message_chunk'
  | 'plan'
  | 'tool_call'
  | 'tool_call_update'
  | 'diff';

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: {
    sessionUpdate: AcpSessionUpdateKind;
    content?: AcpContentBlock;
    entries?: Array<{ content: string; priority?: string; status?: string }>;
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: 'pending' | 'in_progress' | 'completed' | 'failed';
    rawInput?: Record<string, unknown>;
    rawOutput?: unknown;
    path?: string;
    diff?: string;
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title: string;
    kind?: string;
    rawInput?: Record<string, unknown>;
  };
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AcpRequestPermissionResult {
  outcome: AcpPermissionOutcome;
}

export function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg);
}

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return 'id' in msg && 'method' in msg;
}

export function isJsonRpcNotification(
  msg: JsonRpcMessage,
): msg is JsonRpcNotification {
  return !('id' in msg) && 'method' in msg;
}
