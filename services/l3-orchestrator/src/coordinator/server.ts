import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { AcpPermissionOutcome } from '../acp/index.js';
import { BudgetExceededError } from '../machines/index.js';
import {
  InviteError,
  type CreateInviteInput,
  type RedeemInviteInput,
  type TenantService,
  type TenantUpdatePatch,
} from '../tenants/index.js';
import type {
  AgentProfileId,
  DisplayStreamOptions,
  MachineSpec,
} from '../types.js';
import {
  AuthError,
  extractBearerToken,
  requireTenantId,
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
  tenantService?: TenantService;
  corsAllowedOrigins?: string[];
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
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export class ControlPlaneServer {
  private readonly coordinator: CoordinatorEngine;
  private readonly jwtVerifier: JwtVerifier;
  private readonly tenantService?: TenantService;
  private readonly corsAllowedOrigins: ReadonlySet<string>;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WsClientRecord>();

  constructor(config: ControlPlaneServerConfig) {
    this.coordinator = config.coordinator;
    this.jwtVerifier = config.jwtVerifier;
    this.tenantService = config.tenantService;
    this.corsAllowedOrigins = new Set(
      config.corsAllowedOrigins ?? [
        'https://app.exorig.dev',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
      ],
    );
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
    this.wireCoordinatorEvents();
  }

  async listen(
    port = 0,
    host = '127.0.0.1',
  ): Promise<{ port: number; url: string; wsUrl: string }> {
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

  private corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (
      typeof origin === 'string' &&
      (this.corsAllowedOrigins.has('*') || this.corsAllowedOrigins.has(origin))
    ) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Tenant-Id',
        Vary: 'Origin',
      };
    }
    return {};
  }

  private async authenticate(req: IncomingMessage): Promise<AuthClaims> {
    const token = extractBearerToken(req);
    if (!token) {
      throw new AuthError('Missing Bearer JWT token', 401);
    }
    const verified = await this.jwtVerifier.verify(token);
    if (this.tenantService) {
      return this.tenantService.resolveClaims(verified);
    }
    return verified;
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
      const tenantId = requireTenantId(claims);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const record: WsClientRecord = {
          ws,
          tenantId,
          sub: claims.sub,
        };
        this.clients.add(record);
        ws.on('close', () => {
          this.clients.delete(record);
        });
        ws.send(
          JSON.stringify({
            type: 'connected',
            tenantId,
            sub: claims.sub,
          }),
        );
      });
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 401;
      const reason = status === 403 ? 'Forbidden' : 'Unauthorized';
      socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`);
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
    const cors = this.corsHeaders(req);

    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { status: 'ok', service: 'l3-orchestrator' }, cors);
        return;
      }

      const claims = await this.authenticate(req);

      // --- Onboarding & Identity routes (do NOT require tenant_id yet) ---
      if (method === 'GET' && path === '/api/v1/me') {
        if (this.tenantService) {
          const profile = await this.tenantService.getMe(claims);
          sendJson(res, 200, profile, cors);
          return;
        }
        sendJson(
          res,
          200,
          {
            sub: claims.sub,
            email: claims.email,
            tenant_id: claims.tenantId,
            role: claims.role ?? 'member',
            is_admin: claims.role === 'admin',
            needs_onboarding: !claims.tenantId,
          },
          cors,
        );
        return;
      }

      if (method === 'POST' && path === '/api/v1/invites/redeem') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<RedeemInviteInput>(req);
        const result = await svc.redeemInvite(claims, body);
        sendJson(res, 200, result, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/tenant/invites') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<CreateInviteInput>(req);
        const invite = await svc.createInvite(claims, body);
        sendJson(res, 201, { invite }, cors);
        return;
      }

      // --- All routes below strictly require tenant_id from verified JWT ---
      const tenantId = requireTenantId(claims);

      // Tenant Settings & BYOK Vault routes
      if (method === 'GET' && path === '/api/v1/tenant') {
        const svc = this.requireTenantService();
        const tenant = await svc.getTenant(claims);
        sendJson(res, 200, { tenant }, cors);
        return;
      }

      if (method === 'PATCH' && path === '/api/v1/tenant') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<TenantUpdatePatch>(req);
        const tenant = await svc.updateTenant(claims, body);
        sendJson(res, 200, { tenant }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/tenant/byok') {
        const svc = this.requireTenantService();
        const providers = await svc.listByok(claims);
        sendJson(res, 200, { tenant_id: tenantId, providers }, cors);
        return;
      }

      const byokMatch = path.match(/^\/api\/v1\/tenant\/byok\/([^/]+)$/);
      if (byokMatch) {
        const svc = this.requireTenantService();
        const provider = decodeURIComponent(byokMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody<{ api_key?: string; apiKey?: string }>(
            req,
          );
          const rawKey = body.api_key ?? body.apiKey ?? '';
          const meta = await svc.setByok(claims, provider, rawKey);
          sendJson(res, 200, { provider: meta }, cors);
          return;
        }
        if (method === 'DELETE') {
          await svc.deleteByok(claims, provider);
          sendJson(res, 200, { provider, configured: false }, cors);
          return;
        }
      }

      // --- Worker & Coordinator routes (strictly tenant-scoped) ---
      if (method === 'GET' && path === '/api/v1/workers') {
        sendJson(
          res,
          200,
          {
            tenantId,
            workers: this.coordinator.listWorkers(tenantId),
          },
          cors,
        );
        return;
      }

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
          tenantId,
          agentProfile: body.agentProfile,
          machineSpec: body.machineSpec,
          objective: body.objective ?? '',
          cwd: body.cwd,
        });
        sendJson(res, 201, { worker }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/emergency-stop') {
        const summary = await this.coordinator.emergencyStopAll(tenantId);
        sendJson(res, 200, summary, cors);
        return;
      }

      const workerMatch = path.match(/^\/api\/v1\/workers\/([^/]+)(\/.*)?$/);
      if (workerMatch) {
        const workerId = decodeURIComponent(workerMatch[1]);
        const subPath = workerMatch[2] ?? '';

        if (method === 'GET' && subPath === '') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          sendJson(res, 200, { worker }, cors);
          return;
        }

        if (method === 'DELETE' && subPath === '') {
          await this.coordinator.destroyWorker(tenantId, workerId);
          sendJson(res, 200, { destroyed: true, workerId }, cors);
          return;
        }

        if (method === 'POST' && subPath === '/prompt') {
          const body = await readJsonBody<{ prompt: string }>(req);
          const result = await this.coordinator.promptWorker(
            tenantId,
            workerId,
            body.prompt,
          );
          sendJson(res, 200, { result }, cors);
          return;
        }

        if (method === 'POST' && subPath === '/resume') {
          const body = await readJsonBody<{
            agentProfile?: AgentProfileId;
            machineSpec?: MachineSpec;
          }>(req);
          const worker = await this.coordinator.resumeWorker({
            tenantId,
            workerId,
            agentProfile: body.agentProfile,
            machineSpec: body.machineSpec,
          });
          sendJson(res, 200, { worker }, cors);
          return;
        }

        if (method === 'POST' && subPath === '/stop') {
          const body = await readJsonBody<{ destroyMachine?: boolean }>(req);
          const worker = await this.coordinator.stopWorker(tenantId, workerId, {
            destroyMachine: body.destroyMachine,
          });
          sendJson(res, 200, { worker }, cors);
          return;
        }

        if (method === 'POST' && subPath === '/display-stream') {
          const body = await readJsonBody<Partial<DisplayStreamOptions>>(req);
          const ticket = await this.coordinator.getDisplayStreamUrl(
            tenantId,
            workerId,
            {
              ttlMinutes: body.ttlMinutes ?? 30,
              maxBitrateKbps: body.maxBitrateKbps,
            },
          );
          sendJson(res, 200, { ticket }, cors);
          return;
        }

        const approvalMatch = subPath.match(/^\/approvals\/([^/]+)$/);
        if (method === 'POST' && approvalMatch) {
          const approvalId = decodeURIComponent(approvalMatch[1]);
          const body = await readJsonBody<{ outcome: AcpPermissionOutcome }>(req);
          const worker = await this.coordinator.resolveApproval(
            tenantId,
            workerId,
            approvalId,
            body.outcome,
          );
          sendJson(res, 200, { worker }, cors);
          return;
        }
      }

      sendJson(res, 404, { error: 'Route not found' }, cors);
    } catch (err) {
      if (err instanceof AuthError) {
        sendJson(res, err.statusCode, { error: err.message }, cors);
        return;
      }
      if (err instanceof InviteError) {
        sendJson(res, err.statusCode, { error: err.message }, cors);
        return;
      }
      if (err instanceof BudgetExceededError) {
        sendJson(res, 402, { error: err.message, usage: err.usage }, cors);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found') ? 404 : 400;
      sendJson(res, status, { error: message }, cors);
    }
  }

  private requireTenantService(): TenantService {
    if (!this.tenantService) {
      throw new InviteError('Tenant service is not configured on this server', 503);
    }
    return this.tenantService;
  }
}
