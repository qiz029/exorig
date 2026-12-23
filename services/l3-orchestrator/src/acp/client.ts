import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  type AcpAgentCapabilities,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionLoadParams,
  type AcpSessionLoadResult,
  type AcpSessionNewParams,
  type AcpSessionNewResult,
  type AcpSessionPromptParams,
  type AcpSessionPromptResult,
  type AcpSessionUpdateParams,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './protocol.js';

export type PermissionHandler = (
  params: AcpRequestPermissionParams,
) => Promise<AcpRequestPermissionResult>;

export interface AcpClientOptions {
  url: string;
  authToken?: string;
  requestTimeoutMs?: number;
  clientInfo?: { name: string; version: string };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(`ACP RPC error (${err.code}): ${err.message}`);
    this.name = 'AcpRpcError';
    this.code = err.code;
    this.data = err.data;
  }
}

export class AcpClient extends EventEmitter {
  private readonly options: AcpClientOptions;
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private permissionHandler?: PermissionHandler;
  private negotiatedCapabilities: AcpAgentCapabilities = {};
  private connected = false;

  constructor(options: AcpClientOptions) {
    super();
    this.options = options;
  }

  get capabilities(): AcpAgentCapabilities {
    return this.negotiatedCapabilities;
  }

  get isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  async connect(): Promise<void> {
    if (this.isConnected) return;

    const headers: Record<string, string> = {};
    if (this.options.authToken) {
      headers.Authorization = `Bearer ${this.options.authToken}`;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.options.url, { headers });
      this.ws = ws;

      const onOpen = () => {
        ws.off('error', onInitialError);
        this.connected = true;
        this.attachHandlers(ws);
        resolve();
      };

      const onInitialError = (err: Error) => {
        ws.off('open', onOpen);
        reject(err);
      };

      ws.once('open', onOpen);
      ws.once('error', onInitialError);
    });
  }

  async close(): Promise<void> {
    this.connected = false;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('ACP WebSocket connection closed'));
      this.pending.delete(id);
    }

    if (!this.ws) return;
    const ws = this.ws;
    this.ws = undefined;
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    }
  }

  async initialize(
    overrides?: Partial<AcpInitializeParams>,
  ): Promise<AcpInitializeResult> {
    const params: AcpInitializeParams = {
      protocolVersion: overrides?.protocolVersion ?? 1,
      clientInfo: overrides?.clientInfo ??
        this.options.clientInfo ?? {
          name: 'exorig-l3-orchestrator',
          version: '0.1.0',
        },
      clientCapabilities: overrides?.clientCapabilities ?? {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    };

    const result = await this.request<AcpInitializeParams, AcpInitializeResult>(
      ACP_METHODS.INITIALIZE,
      params,
    );
    this.negotiatedCapabilities = result.agentCapabilities ?? {};
    return result;
  }

  async sessionNew(params: AcpSessionNewParams): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewParams, AcpSessionNewResult>(
      ACP_METHODS.SESSION_NEW,
      params,
    );
  }

  async sessionLoad(
    params: AcpSessionLoadParams,
  ): Promise<AcpSessionLoadResult> {
    if (!this.negotiatedCapabilities.loadSession) {
      throw new Error(
        'Agent did not negotiate loadSession capability during initialize',
      );
    }
    return this.request<AcpSessionLoadParams, AcpSessionLoadResult>(
      ACP_METHODS.SESSION_LOAD,
      params,
    );
  }

  async sessionPrompt(
    params: AcpSessionPromptParams,
  ): Promise<AcpSessionPromptResult> {
    return this.request<AcpSessionPromptParams, AcpSessionPromptResult>(
      ACP_METHODS.SESSION_PROMPT,
      params,
      // Prompts may pause for human permission approval, so do not force short timeout unless requested.
      this.options.requestTimeoutMs ?? 0,
    );
  }

  async sessionCancel(sessionId: string): Promise<void> {
    this.notify(ACP_METHODS.SESSION_CANCEL, { sessionId });
  }

  notify<TParams>(method: string, params?: TParams): void {
    this.sendRaw({
      jsonrpc: JSONRPC_VERSION,
      method,
      params,
    });
  }

  request<TParams, TResult>(
    method: string,
    params?: TParams,
    timeoutOverrideMs?: number,
  ): Promise<TResult> {
    if (!this.isConnected) {
      return Promise.reject(new Error('ACP client is not connected'));
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest<TParams> = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      params,
    };

    const timeoutMs =
      timeoutOverrideMs !== undefined
        ? timeoutOverrideMs
        : (this.options.requestTimeoutMs ?? 30_000);

    return new Promise<TResult>((resolve, reject) => {
      const entry: PendingRpc = {
        resolve: (value) => resolve(value as TResult),
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP RPC request timed out: ${method} (id=${id})`));
        }, timeoutMs);
      }

      this.pending.set(id, entry);
      try {
        this.sendRaw(payload);
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private attachHandlers(ws: WebSocket): void {
    ws.on('message', (data) => {
      const text =
        typeof data === 'string'
          ? data
          : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.concat(data as Buffer[]).toString('utf8');

      // Support single message or newline-delimited frames
      const lines = text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      for (const line of lines) {
        this.handleRawLine(line);
      }
    });

    ws.on('close', () => {
      this.connected = false;
      for (const [id, entry] of this.pending.entries()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error('ACP WebSocket disconnected'));
        this.pending.delete(id);
      }
      this.emit('close');
    });

    ws.on('error', (err) => {
      this.emit('error', err);
    });
  }

  private handleRawLine(line: string): void {
    let parsed: JsonRpcMessage;
    try {
      parsed = JSON.parse(line) as JsonRpcMessage;
    } catch (err) {
      this.emit('protocol_error', err, line);
      return;
    }

    if (isJsonRpcResponse(parsed)) {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(parsed.id);

      if (parsed.error) {
        pending.reject(new AcpRpcError(parsed.error));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (isJsonRpcNotification(parsed)) {
      if (parsed.method === ACP_METHODS.SESSION_UPDATE) {
        this.emit('session_update', parsed.params as AcpSessionUpdateParams);
      }
      this.emit('notification', parsed);
      return;
    }

    if (isJsonRpcRequest(parsed)) {
      void this.handleIncomingRequest(parsed);
    }
  }

  private async handleIncomingRequest(req: JsonRpcRequest): Promise<void> {
    if (req.method === ACP_METHODS.SESSION_REQUEST_PERMISSION) {
      const params = req.params as AcpRequestPermissionParams;
      this.emit('permission_request', params);

      if (!this.permissionHandler) {
        this.sendResponse({
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: { outcome: { outcome: 'cancelled' } },
        });
        return;
      }

      try {
        const result = await this.permissionHandler(params);
        if (this.isConnected) {
          this.sendResponse({
            jsonrpc: JSONRPC_VERSION,
            id: req.id,
            result,
          });
        }
      } catch (err) {
        if (this.isConnected) {
          this.sendResponse({
            jsonrpc: JSONRPC_VERSION,
            id: req.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
      return;
    }

    this.sendResponse({
      jsonrpc: JSONRPC_VERSION,
      id: req.id,
      error: {
        code: -32601,
        message: `Unsupported client method: ${req.method}`,
      },
    });
  }

  private sendResponse(resp: JsonRpcResponse): void {
    this.sendRaw(resp);
  }

  private sendRaw(msg: JsonRpcMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send JSON-RPC message: WebSocket is not open');
    }
    this.ws.send(JSON.stringify(msg));
  }
}
