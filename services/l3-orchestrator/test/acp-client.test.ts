import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  AcpClient,
  defaultAdapterRegistry,
  type AcpSessionUpdateParams,
} from '../src/acp/index.js';
import { MockAcpServer } from './mock-acp-server.js';

describe('ACP Client & Adapter Registry', () => {
  const server = new MockAcpServer({
    agentName: 'claude-code-mock',
    loadSession: true,
    expectedAuthToken: 'sidecar-secret-token',
  });
  let url: string;

  before(async () => {
    url = await server.start();
  });

  after(async () => {
    await server.stop();
  });

  it('registers claude-code, codex, and antigravity adapter profiles and filters BYOK env', () => {
    const ids = defaultAdapterRegistry
      .list()
      .map((p) => p.id)
      .sort();
    assert.deepEqual(ids, ['antigravity', 'claude-code', 'codex']);

    assert.equal(
      defaultAdapterRegistry.get('claude-code').adapterCommand,
      'claude-agent-acp',
    );
    assert.equal(defaultAdapterRegistry.get('codex').adapterCommand, 'codex-acp');
    assert.equal(
      defaultAdapterRegistry.get('antigravity').adapterCommand,
      'antigravity-acp',
    );

    const byok = defaultAdapterRegistry.selectByokEnv('codex', {
      OPENAI_API_KEY: 'sk-test-123',
      ANTHROPIC_API_KEY: 'should-not-leak',
      AWS_SECRET_ACCESS_KEY: 'never-leak',
    });
    assert.deepEqual(byok, { OPENAI_API_KEY: 'sk-test-123' });
  });

  it('completes initialize, session/new, session/load, session/prompt, session/update, and session/request_permission', async () => {
    const client = new AcpClient({
      url,
      authToken: 'sidecar-secret-token',
    });

    const updates: AcpSessionUpdateParams[] = [];
    client.on('session_update', (u: AcpSessionUpdateParams) => {
      updates.push(u);
    });

    let sawPermissionTitle = '';
    client.setPermissionHandler(async (params) => {
      sawPermissionTitle = params.toolCall.title;
      return {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      };
    });

    await client.connect();
    const initRes = await client.initialize();
    assert.equal(initRes.agentCapabilities.loadSession, true);

    const created = await client.sessionNew({ cwd: '/workspace', mcpServers: [] });
    assert.ok(created.sessionId.startsWith('sess-claude-code-mock-'));

    const loaded = await client.sessionLoad({
      sessionId: created.sessionId,
      cwd: '/workspace',
      mcpServers: [],
    });
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.sessionId, created.sessionId);

    const promptRes = await client.sessionPrompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Run build and TRIGGER_PERMISSION' }],
    });

    assert.equal(promptRes.stopReason, 'end_turn');
    assert.equal(
      sawPermissionTitle,
      'Export verified checkpoint to external repository',
    );
    assert.ok(updates.some((u) => u.update.sessionUpdate === 'plan'));
    assert.ok(
      updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk'),
    );

    await client.close();
  });
});
