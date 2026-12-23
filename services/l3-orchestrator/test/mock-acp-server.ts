import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  isJsonRpcResponse,
  type AcpPermissionOutcome,
  type AcpSessionLoadParams,
  type AcpSessionNewParams,
  type AcpSessionPromptParams,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from '../src/acp/protocol.js';

export interface MockAcpServerOptions {
  agentName?: string;
  loadSession?: boolean;
  expectedAuthToken?: string;
}

export class MockAcpServer {
  private wss?: WebSocketServer;
  private readonly options: MockAcpServerOptions;
  private sessionSeq = 1;
  private reqSeq = 1000;
  readonly receivedMethods: string[] = [];
  readonly loadedSessionIds: string[] = [];
  readonly newSessionParams: AcpSessionNewParams[] = [];
  readonly receivedPrompts: Array<{ sessionId: string; text: string }> = [];
  readonly permissionOutcomes: AcpPermissionOutcome[] = [];
  private readonly pendingServerRequests = new Map<
    number | string,
    (res: unknown) => void
  >();

  constructor(options: MockAcpServerOptions = {}) {
    this.options = options;
  }

  async start(): Promise<string> {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => {
      this.wss!.once('listening', () => resolve());
    });

    this.wss.on('connection', (ws, req) => {
      if (this.options.expectedAuthToken) {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${this.options.expectedAuthToken}`) {
          ws.close(1008, 'Unauthorized');
          return;
        }
      }

      ws.on('message', (data) => {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Buffer.concat(data as Buffer[]).toString('utf8');
        const msg = JSON.parse(text) as JsonRpcMessage;

        if (isJsonRpcResponse(msg)) {
          const resolver = this.pendingServerRequests.get(msg.id);
          if (resolver) {
            this.pendingServerRequests.delete(msg.id);
            resolver(msg.result);
          }
          return;
        }

        if (isJsonRpcRequest(msg)) {
          void this.handleRequest(ws, msg);
        }
      });
    });

    const addr = this.wss.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.wss) return;
    for (const client of this.wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    this.wss = undefined;
  }

  private async handleRequest(ws: WebSocket, req: JsonRpcRequest): Promise<void> {
    this.receivedMethods.push(req.method);

    switch (req.method) {
      case ACP_METHODS.INITIALIZE: {
        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: {
            protocolVersion: 1,
            agentInfo: {
              name: this.options.agentName ?? 'mock-acp-agent',
              version: '1.0.0',
            },
            agentCapabilities: {
              loadSession: this.options.loadSession ?? true,
              promptCapabilities: { embeddedContext: true },
            },
          },
        });
        return;
      }

      case ACP_METHODS.SESSION_NEW: {
        const params = req.params as AcpSessionNewParams;
        this.newSessionParams.push(params);
        const sessionId = `sess-${this.options.agentName ?? 'agent'}-${this.sessionSeq++}`;
        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: { sessionId },
        });
        return;
      }

      case ACP_METHODS.SESSION_LOAD: {
        const params = req.params as AcpSessionLoadParams;
        this.loadedSessionIds.push(params.sessionId);
        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: { sessionId: params.sessionId, loaded: true },
        });
        return;
      }

      case ACP_METHODS.SESSION_PROMPT: {
        const params = req.params as AcpSessionPromptParams;
        const promptText = params.prompt
          .map((p) => (p.type === 'text' ? p.text : (p.text ?? p.uri)))
          .join('\n');
        this.receivedPrompts.push({ sessionId: params.sessionId, text: promptText });

        // Stream a plan update and agent message chunk
        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          method: ACP_METHODS.SESSION_UPDATE,
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'plan',
              entries: [
                { content: `Execute: ${promptText.slice(0, 60)}`, status: 'in_progress' },
              ],
            },
          },
        });

        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          method: ACP_METHODS.SESSION_UPDATE,
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Processed: ${promptText}` },
            },
          },
        });

        if (promptText.includes('TRIGGER_PERMISSION')) {
          const permReqId = this.reqSeq++;
          const permResult = await new Promise<{ outcome: AcpPermissionOutcome }>(
            (resolve) => {
              this.pendingServerRequests.set(permReqId, (res) =>
                resolve(res as { outcome: AcpPermissionOutcome }),
              );
              this.send(ws, {
                jsonrpc: JSONRPC_VERSION,
                id: permReqId,
                method: ACP_METHODS.SESSION_REQUEST_PERMISSION,
                params: {
                  sessionId: params.sessionId,
                  toolCall: {
                    toolCallId: `tc-${permReqId}`,
                    title: 'Export verified checkpoint to external repository',
                    kind: 'external_write',
                    rawInput: { branch: 'exorig/cp-001' },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Approve once', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              });
            },
          );
          this.permissionOutcomes.push(permResult.outcome);

          const stopReason =
            permResult.outcome.outcome === 'selected' &&
            permResult.outcome.optionId.startsWith('allow')
              ? 'end_turn'
              : 'cancelled';

          this.send(ws, {
            jsonrpc: JSONRPC_VERSION,
            id: req.id,
            result: { stopReason },
          });
          return;
        }

        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: { stopReason: 'end_turn' },
        });
        return;
      }

      default: {
        this.send(ws, {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
      }
    }
  }

  private send(ws: WebSocket, msg: JsonRpcMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
}
