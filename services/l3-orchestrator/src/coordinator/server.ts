import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { AcpPermissionOutcome } from '../acp/index.js';
import { BudgetExceededError } from '../machines/index.js';
import type {
  AgentProfileId,
  DisplayStreamOptions,
  MachineSpec,
} from '../types.js';
import {
  AuthError,
  extractBearerToken,
  type AuthClaims,
  type JwtVerifier,
} from './auth.js';
import type {
  AcpStreamEvent,
  ApprovalEvent,
  CoordinatorEngine,
} from './coordinator.js';
import type { StateTransitionEvent } from './state-machine.js';

export interface ControlPlaneServerConfig {
  coordinator: CoordinatorEngine;
  jwtVerifier: JwtVerifier;
}

interface WsClientRecord {
  ws: WebSocket;
  tenantId: string;
  sub: string;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export class ControlPlaneServer {
  private readonly coordinator: CoordinatorEngine;
  private readonly jwtVerifier: JwtVerifier;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WsClientRecord>();

  constructor(config: ControlPlaneServerConfig) {
    this.coordinator = config.coordinator;
    this.jwtVerifier = config.jwtVerifier;
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
    this.wireCoordinatorEvents();
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<{ port: number; url: string; wsUrl: string }> {
    await new Promise<void>((resolve) => {
      this.httpServer.listen(port, host, () => resolve());
    });
    const addr = this.httpServer.address() as AddressInfo;
    return {
      port: addr.port,
      url: `http://${host}:${addr.port}`,
      wsUrl: `ws://${host}:${addr.port}/api/v1/ws`,
    };
  }

  async close(): Promise<void> {
    for (const c of this.clients) {
      c.ws.close();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private wireCoordinatorEvents(): void {
    this.coordinator.on('acp_session_update', (evt: AcpStreamEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on('approval_requested', (evt: ApprovalEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on('approval_resolved', (evt: ApprovalEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on('state_changed', (evt: StateTransitionEvent) => {
      this.broadcastToTenant(evt.tenantId, {
        type: 'worker_state_changed',
        ...evt,
      });
    });
  }

  private broadcastToTenant(tenantId: string, event: unknown): void {
    const serialized = JSON.stringify(event);
    for (const client of this.clients) {
      if (
        client.tenantId === tenantId &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        client.ws.send(serialized);
      }
    }
  }

  private async authenticate(req: IncomingMessage): Promise<AuthClaims> {
    const token = extractBearerToken(req);
    if (!token) {
      throw new AuthError('Missing Bearer JWT token', 401);
    }
    return this.jwtVerifier.verify(token);
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): Promise<void> {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/api/v1/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      const claims = await this.authenticate(req);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const record: WsClientRecord = {
          ws,
          tenantId: claims.tenantId,
          sub: claims.sub,
        };
        this.clients.add(record);
        ws.on('close', () => {
          this.clients.delete(record);
        });
        ws.send(
          JSON.stringify({
            type: 'connected',
            tenantId: claims.tenantId,
            sub: claims.sub,
          }),
        );
      });
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 401;
      socket.write(`HTTP/1.1 ${status} Unauthorized\r\n\r\n`);
      socket.destroy();
    }
  }

  private async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    try {
      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { status: 'ok', service: 'l3-orchestrator' });
        return;
      }

      const claims = await this.authenticate(req);

      // GET /api/v1/workers
      if (method === 'GET' && path === '/api/v1/workers') {
        sendJson(res, 200, {
          tenantId: claims.tenantId,
          workers: this.coordinator.listWorkers(claims.tenantId),
        });
        return;
      }

      // POST /api/v1/workers
      if (method === 'POST' && path === '/api/v1/workers') {
        const body = await readJsonBody<{
          workerId?: string;
          agentProfile: AgentProfileId;
          machineSpec: MachineSpec;
          objective: string;
          cwd?: string;
        }>(req);
        const worker = await this.coordinator.createWorker({
          workerId: body.workerId,
          tenantId: claims.tenantId,
          agentProfile: body.agentProfile,
          machineSpec: body.machineSpec,
          objective: body.objective ?? '',
          cwd: body.cwd,
        });
        sendJson(res, 201, { worker });
        return;
      }

      // POST /api/v1/emergency-stop
      if (method === 'POST' && path === '/api/v1/emergency-stop') {
        const summary = await this.coordinator.emergencyStopAll(claims.tenantId);
        sendJson(res, 200, summary);
        return;
      }

      // Worker-scoped routes: /api/v1/workers/:workerId/...
      const workerMatch = path.match(/^\/api\/v1\/workers\/([^/]+)(\/.*)?$/);
      if (workerMatch) {
        const workerId = decodeURIComponent(workerMatch[1]);
        const subPath = workerMatch[2] ?? '';

        if (method === 'GET' && subPath === '') {
          const worker = this.coordinator.getWorker(claims.tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' });
            return;
          }
          sendJson(res, 200, { worker });
          return;
        }

        if (method === 'DELETE' && subPath === '') {
          await this.coordinator.destroyWorker(claims.tenantId, workerId);
          sendJson(res, 200, { destroyed: true, workerId });
          return;
        }

        if (method === 'POST' && subPath === '/prompt') {
          const body = await readJsonBody<{ prompt: string }>(req);
          const result = await this.coordinator.promptWorker(
            claims.tenantId,
            workerId,
            body.prompt,
          );
          sendJson(res, 200, { result });
          return;
        }

        if (method === 'POST' && subPath === '/resume') {
          const body = await readJsonBody<{
            agentProfile?: AgentProfileId;
            machineSpec?: MachineSpec;
          }>(req);
          const worker = await this.coordinator.resumeWorker({
            tenantId: claims.tenantId,
            workerId,
            agentProfile: body.agentProfile,
            machineSpec: body.machineSpec,
          });
          sendJson(res, 200, { worker });
          return;
        }

        if (method === 'POST' && subPath === '/stop') {
          const body = await readJsonBody<{ destroyMachine?: boolean }>(req);
          const worker = await this.coordinator.stopWorker(
            claims.tenantId,
            workerId,
            { destroyMachine: body.destroyMachine },
          );
          sendJson(res, 200, { worker });
          return;
        }

        if (method === 'POST' && subPath === '/display-stream') {
          const body = await readJsonBody<Partial<DisplayStreamOptions>>(req);
          const ticket = await this.coordinator.getDisplayStreamUrl(
            claims.tenantId,
            workerId,
            {
              ttlMinutes: body.ttlMinutes ?? 30,
              maxBitrateKbps: body.maxBitrateKbps,
            },
          );
          sendJson(res, 200, { ticket });
          return;
        }

        const approvalMatch = subPath.match(/^\/approvals\/([^/]+)$/);
        if (method === 'POST' && approvalMatch) {
          const approvalId = decodeURIComponent(approvalMatch[1]);
          const body = await readJsonBody<{ outcome: AcpPermissionOutcome }>(req);
          const worker = await this.coordinator.resolveApproval(
            claims.tenantId,
            workerId,
            approvalId,
            body.outcome,
          );
          sendJson(res, 200, { worker });
          return;
        }
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      if (err instanceof AuthError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof BudgetExceededError) {
        sendJson(res, 402, { error: err.message, usage: err.usage });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found') ? 404 : 400;
      sendJson(res, status, { error: message });
    }
  }
}
