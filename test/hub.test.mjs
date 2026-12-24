import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  GMAIL_CONNECTOR_ID,
  OUTLOOK_EMAIL_CONNECTOR_ID,
  ICLOUD_MAIL_CONNECTOR_ID,
  isCustomUserMcpAppId,
  isDefaultSharedAccountApp,
  enrichChatgptToolResult,
  extractSubMcpCatalog,
  extractToolLinkAccounts,
  formatSubMcpInstructions,
  normalizeToolDefinition,
  sanitizeInputSchema,
  sharedToolName,
  McpGateway,
} from '../src/hub.mjs';

const mockApps = [
  { id: 'asdk_app_mem', name: 'MemoryBridge MCP', enabled: true, callable: true },
  { id: 'asdk_app_dev', name: 'Build Tools', enabled: true, callable: true },
  { id: 'connector_openai_pets', name: 'Pets', enabled: true, callable: true },
  { id: 'connector_github', name: 'GitHub', enabled: true, callable: true },
];

const mockServers = [
  {
    name: 'codex_apps',
    tools: {
      'memorybridge.memory_status': {
        name: 'memorybridge.memory_status',
        description: 'Check memory health',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          connector_id: 'asdk_app_mem',
          connector_name: 'MemoryBridge MCP',
          connector_description: 'Long-term memory and RAG hub',
        },
      },
      'build_tools.exec': {
        name: 'build_tools.exec',
        description: 'Run dev command',
        inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } },
        _meta: {
          connector_id: 'asdk_app_dev',
          connector_name: 'Build Tools',
          connector_description: 'Remote dev execution bridge',
        },
      },
      'pets.adopt': {
        name: 'pets.adopt',
        description: 'Adopt a pet',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          connector_id: 'connector_openai_pets',
          connector_name: 'Pets',
        },
      },
      'github.list_prs': {
        name: 'github.list_prs',
        description: 'List PRs',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          connector_id: 'connector_github',
          connector_name: 'GitHub',
        },
      },
    },
  },
];

test('filters to user-built custom MCPs (asdk_app_*) by default and exposes sub-MCP instructions', async () => {
  assert.equal(isCustomUserMcpAppId('asdk_app_memory_fixture'), true);
  assert.equal(isCustomUserMcpAppId('connector_openai_pets'), false);
  assert.equal(isCustomUserMcpAppId('connector_example'), false);

  const enriched = enrichChatgptToolResult({
    content: [{ type: 'text', text: 'Action completed.' }],
    structuredContent: { status: 'healthy', count: 42 },
    isError: null,
    _meta: null,
  });
  assert.match(enriched.content[0].text, /"status": "healthy"/);
  assert.equal(enriched.structuredContent.count, 42);

  const personalCat = extractSubMcpCatalog({ servers: mockServers, apps: mockApps, scopeMode: 'personal' });
  assert.equal(personalCat.subMcps.length, 2);
  assert.deepEqual(personalCat.subMcps.map((s) => s.name), ['Build Tools', 'MemoryBridge MCP']);
  assert.equal(personalCat.totalTools, 2);

  const allCat = extractSubMcpCatalog({ servers: mockServers, apps: mockApps, scopeMode: 'all' });
  assert.equal(allCat.subMcps.length, 4);
  assert.equal(allCat.totalTools, 4);

  const instructions = formatSubMcpInstructions(personalCat.subMcps, personalCat.totalTools);
  assert.match(instructions, /当前共挂载 2 个子 MCP，合计 2 个工具/);
  assert.match(instructions, /MemoryBridge MCP/);
  assert.match(instructions, /Build Tools/);
});

test('McpGateway supports stdio dispatch and HTTP/SSE transport', async (t) => {
  const hub = new McpGateway({
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 'ephemeral-1' } };
        if (method === 'app/installed') return { apps: mockApps };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'mcpServerStatus/list') return { data: mockServers, nextCursor: null };
        if (method === 'mcpServer/tool/call') {
          return {
            content: [{ type: 'text', text: 'Action completed.' }],
            structuredContent: { ok: true, subMcp: 'MemoryBridge MCP' },
          };
        }
        throw new Error(`Unexpected: ${method}`);
      },
    }),
  });
  t.after(() => hub.close());

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    void hub.handleHttpRequest(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const initRpc = await hub.dispatch('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(Array.isArray(initRpc.serverInfo.icons), true);
  assert.equal(initRpc.serverInfo.icons.length >= 3, true);

  const statusRes = await fetch(`http://127.0.0.1:${port}/mcp`);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.totalSubMcps, 2);
  assert.equal(statusJson.totalTools, 2);

  const rpcRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'memorybridge.memory_status',
        arguments: {},
      },
    }),
  });
  const rpcJson = await rpcRes.json();
  assert.match(rpcJson.result.content[0].text, /"subMcp": "MemoryBridge MCP"/);
});

function mockHub(t, override = async () => undefined) {
  const hub = new McpGateway({
    getClient: async () => ({
      request: async (method, params) => {
        const value = await override(method, params);
        if (value !== undefined) return value;
        if (method === 'thread/start') return { thread: { id: 'isolated' } };
        if (method === 'app/installed') return { apps: mockApps };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'mcpServerStatus/list') return { data: mockServers };
        throw new Error(`Unexpected method: ${method}`);
      },
    }),
  });
  t.after(() => hub.close());
  return hub;
}

async function serveHub(t, hub) {
  const server = http.createServer((req, res) => {
    void hub.handleHttpRequest(req, res, new URL(req.url, 'http://localhost')).catch((error) => {
      res.writeHead(500);
      res.end(error.message);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('personal scope never expands when custom apps or installed-app permissions are absent', () => {
  const local = { name: 'local', tools: { run: { name: 'run' } } };
  for (const apps of [[], mockApps.filter((app) => !isCustomUserMcpAppId(app.id))]) {
    const cat = extractSubMcpCatalog({ servers: [...mockServers, local], apps });
    assert.equal(cat.totalTools, 0);
    assert.equal(cat.filterToCustomOnly, true);
  }
  assert.equal(extractSubMcpCatalog({ servers: mockServers, apps: [], scopeMode: 'all' }).totalTools, 0);
  const disabled = mockApps.map((app) => ({ ...app, enabled: false }));
  assert.equal(extractSubMcpCatalog({ servers: mockServers, apps: disabled, scopeMode: 'all' }).totalTools, 0);
});

test('oversized catalogs preserve direct discovery and keep scope checks on refresh', async (t) => {
  const hub = new McpGateway({ upstreamsConfig: { upstreams: [] }, syncAntigravity: false });
  t.after(() => hub.close());
  const tools = new Map(Array.from({ length: 300 }, (_, i) => {
    const name = 'app_' + i;
    return [name, { definition: { name } }];
  }));
  tools.set('z__direct', { isDirectUpstream: true, definition: { name: 'z__direct' } });
  hub.catalog = async ({ scopeMode }) => {
    if (scopeMode !== 'all') throw new Error('not available');
    return { tools, totalTools: tools.size };
  };
  const { tools: full, nextCursor } = await hub.dispatch('tools/list', {}, { scopeMode: 'all' });
  assert.equal(full.length, 303);
  assert.ok(nextCursor);
  const tail = await hub.dispatch('tools/list', { cursor: nextCursor }, { scopeMode: 'all' });
  assert.equal(tail.tools.length, 1);
  assert.equal(tail.nextCursor, undefined);
  assert.equal(new Set([...full, ...tail.tools].map(x => x.name)).size, 304);
  await assert.rejects(hub.dispatch('tools/list', { cursor: nextCursor }), { rpcCode: -32602 });
  tools.delete('app_10');
  await assert.rejects(hub.dispatch('tools/list', { cursor: nextCursor }, { scopeMode: 'all' }), { rpcCode: -32602 });
  assert.ok(full.some(x => x.name === 'z__direct'));
  assert.deepEqual((await hub.dispatch('tools/list')).tools.map(x => x.name), ['list_sub_mcps', 'search_tools', 'call_tool']);
});

test('permission lookup errors cannot expose or call cached connector tools', async (t) => {
  let unavailable = false;
  let calls = 0;
  const hub = mockHub(t, async (method) => {
    if (method === 'app/installed' && unavailable) throw new Error('permissions unavailable');
    if (method === 'mcpServer/tool/call') calls += 1;
  });
  assert.equal((await hub.catalog()).totalTools, 2);
  unavailable = true;
  await assert.rejects(hub.catalog({ forceRefresh: true }), /permissions unavailable/);
  await assert.rejects(hub.dispatch('tools/call', { name: 'build_tools.exec', arguments: {} }), /permissions unavailable/);
  assert.equal(calls, 0);
  assert.deepEqual((await hub.dispatch('tools/list')).tools.map((tool) => tool.name), ['list_sub_mcps', 'search_tools', 'call_tool']);
});

test('tool failures are not replayed even when error text resembles a missing thread', async (t) => {
  let calls = 0;
  let threads = 0;
  const hub = mockHub(t, async (method) => {
    if (method === 'thread/start') { threads += 1; return { thread: { id: 'isolated' } }; }
    if (method === 'mcpServer/tool/call') {
      calls += 1;
      throw new Error('thread not found after operation committed');
    }
  });
  await assert.rejects(hub.dispatch('tools/call', { name: 'build_tools.exec', arguments: { cmd: 'mock' } }), /operation committed/);
  assert.equal(calls, 1);
  assert.equal(threads, 1);
});

test('failure to create an isolated thread never borrows an existing user thread', async (t) => {
  const methods = [];
  const hub = mockHub(t, async (method) => {
    methods.push(method);
    if (method === 'thread/start') throw new Error('thread creation failed');
  });
  await assert.rejects(hub.catalog(), /thread creation failed/);
  assert.deepEqual(methods, ['thread/start']);
});

test('concurrent catalog and HTTP requests keep personal and all scopes isolated', async (t) => {
  const hub = mockHub(t);
  const [all, personal] = await Promise.all([hub.catalog({ scopeMode: 'all' }), hub.catalog({ scopeMode: 'personal' })]);
  assert.equal(all.totalTools, 4);
  assert.equal(personal.totalTools, 2);
  const base = await serveHub(t, hub);
  const statuses = await Promise.all(['/mcp?scope=all', '/mcp?scope=personal', '/mcp'].map(async (path) => (await fetch(base + path)).json()));
  assert.deepEqual(statuses.map((row) => [row.scopeMode, row.totalTools]), [['all', 4], ['personal', 2], ['personal', 2]]);
  const invoke = async (scope) => (await fetch(`${base}/mcp${scope}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_sub_mcps', arguments: {} } }),
  })).json();
  assert.equal((await invoke('?scope=all')).result.structuredContent.totalTools, 4);
  assert.equal((await invoke('')).result.structuredContent.totalTools, 2);
  assert.equal(hub.scopeMode, 'personal');
});

test('SSE sessions retain their original scope and reject unknown session IDs', async (t) => {
  const hub = mockHub(t);
  const base = await serveHub(t, hub);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${base}/mcp/sse?scope=personal`, { signal: controller.signal });
  const reader = stream.body.getReader();
  const endpoint = new TextDecoder().decode((await reader.read()).value).match(/data: (.+)/)[1];
  const response = await fetch(base + endpoint + '&scope=all', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_sub_mcps', arguments: {} } }),
  });
  assert.equal(response.status, 202);
  const message = new TextDecoder().decode((await reader.read()).value).match(/data: (.+)/)[1];
  assert.equal(JSON.parse(message).result.structuredContent.totalTools, 2);
  const missing = await fetch(`${base}/mcp/messages?sessionId=unknown`, { method: 'POST', body: '{}' });
  assert.equal(missing.status, 404);
  await reader.cancel();
});

test('configured OAuth files fail closed before binding an HTTP listener', async (t) => {
  const { runHttpMcpServer } = await import('../src/hub.mjs');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-auth-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'oauth.json');
  await assert.rejects(runHttpMcpServer({ port: 0, oauthConfigPath: config }), { code: 'ENOENT' });
  await fs.writeFile(config, '{malformed');
  await assert.rejects(runHttpMcpServer({ port: 0, oauthConfigPath: config }), SyntaxError);
  await fs.writeFile(config, 'null');
  await assert.rejects(runHttpMcpServer({ port: 0, oauthConfigPath: config }), /OAuth configuration must be an object/);
});

test('permission failure invalidates all scopes and concurrent requests share the refresh', async (t) => {
  let unavailable = false;
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const hub = mockHub(t, async (method, params) => {
    if (method === 'app/installed' && unavailable && !params.forceRefresh) {
      started();
      await blocked;
      throw new Error('permissions unavailable');
    }
    if (method === 'mcpServer/tool/call') { calls += 1; return { content: [] }; }
  });
  await hub.catalog({ scopeMode: 'personal' });
  await hub.catalog({ scopeMode: 'all' });
  unavailable = true;
  const refresh = assert.rejects(hub.catalog({ scopeMode: 'personal', forceRefresh: true }), /permissions unavailable/);
  await entered;
  const concurrent = assert.rejects(hub.dispatch('tools/call', { name: 'github.list_prs', arguments: {} }, { scopeMode: 'all' }), /permissions unavailable/);
  release();
  await Promise.all([refresh, concurrent]);
  await assert.rejects(hub.dispatch('tools/call', { name: 'github.list_prs', arguments: {} }, { scopeMode: 'all' }), /permissions unavailable/);
  assert.equal(calls, 0);
});

test('successful permission refresh revokes cached access in every scope', async (t) => {
  let apps = mockApps;
  const hub = mockHub(t, async (method) => (method === 'app/installed' ? { apps } : undefined));
  assert.equal((await hub.catalog({ scopeMode: 'all' })).totalTools, 4);
  apps = [];
  assert.equal((await hub.catalog({ scopeMode: 'personal', forceRefresh: true })).totalTools, 0);
  assert.equal((await hub.catalog({ scopeMode: 'all' })).totalTools, 0);
});

test('incomplete OAuth objects stop startup instead of silently accepting broken config', async () => {
  const { runHttpMcpServer } = await import('../src/hub.mjs');
  await assert.rejects(runHttpMcpServer({ port: 0, oauthConfig: {} }), /OAuth configuration is incomplete/);
});

test('personal scope exposes authorized Gmail, Outlook, and iCloud Mail connectors by default and honors additionalAccountApps', () => {
  assert.equal(isDefaultSharedAccountApp({ id: GMAIL_CONNECTOR_ID, runtimeName: 'Gmail' }), true);
  assert.equal(isDefaultSharedAccountApp({ id: 'connector_alt_gmail', runtimeName: 'Gmail' }), true);
  assert.equal(isDefaultSharedAccountApp({ id: 'connector_openai_gmail_test', runtimeName: 'Gmail' }), false);
  assert.equal(isDefaultSharedAccountApp({ id: 'connector_outlook_lookalike', runtimeName: 'Microsoft Outlook Email' }), false);
  assert.equal(isDefaultSharedAccountApp({ id: ICLOUD_MAIL_CONNECTOR_ID, runtimeName: 'iCloud Mail' }), true);
  assert.equal(isDefaultSharedAccountApp({ id: 'connector_icloud_lookalike', runtimeName: 'iCloud Mail' }), false);

  const apps = [
    ...mockApps,
    { id: GMAIL_CONNECTOR_ID, name: 'Gmail', runtimeName: 'Gmail', enabled: true, callable: true },
    { id: OUTLOOK_EMAIL_CONNECTOR_ID, runtimeName: 'Microsoft Outlook Email', enabled: true, callable: true },
    { id: ICLOUD_MAIL_CONNECTOR_ID, runtimeName: 'iCloud Mail', enabled: true, callable: true },
    { id: 'connector_calendar', name: 'Calendar', enabled: true, callable: true },
  ];
  const servers = [
    {
      name: 'codex_apps',
      tools: {
        ...mockServers[0].tools,
        'gmail.search_emails': {
          name: 'gmail.search_emails',
          description: 'Search emails',
          inputSchema: { type: 'object', properties: {} },
          _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail', connector_description: 'Gmail tools' },
        },
        'microsoft_outlook_email.search_messages': {
          description: 'Search Microsoft Outlook Email',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          _meta: { connector_id: OUTLOOK_EMAIL_CONNECTOR_ID, connector_name: 'Microsoft Outlook Email' },
        },
        'icloud_mail.search_messages': {
          description: 'Search iCloud Mail',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          _meta: { connector_id: ICLOUD_MAIL_CONNECTOR_ID, connector_name: 'iCloud Mail' },
        },
        'calendar.list': {
          name: 'calendar.list',
          description: 'List events',
          inputSchema: { type: 'object', properties: {} },
          _meta: { connector_id: 'connector_calendar', connector_name: 'Calendar' },
        },
      },
    },
  ];

  const personal = extractSubMcpCatalog({ servers, apps, scopeMode: 'personal' });
  assert.deepEqual(personal.subMcps.map((s) => s.name), ['Build Tools', 'MemoryBridge MCP', 'Gmail', 'iCloud Mail', 'Microsoft Outlook Email']);
  assert.equal(personal.totalTools, 5);
  const withExtra = extractSubMcpCatalog({ servers, apps, scopeMode: 'personal', additionalAccountApps: ['connector_calendar'] });
  assert.equal(withExtra.totalTools, 6);
});

test('direct upstreams bypass codex_apps, preserve legacy codex_apps__* hashes, and survive codex offline', async (t) => {
  let oauthCalls = 0;
  let directCalls = 0;
  let codexToolCalls = 0;
  let codexOnline = true;

  // Mock OAuth + Streamable HTTP SSE MCP + Spaceship API server
  const upstreamHttp = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/oauth/token') {
      oauthCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'fixture', expires_in: 3600 }));
      return;
    }

    if (req.url === '/mcp/memorybridge') {
      assert.equal(req.headers.authorization, 'Bearer fixture');
      if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
      const rpc = JSON.parse(body);
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-mb-1' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', instructions: 'Direct MB' } })}\n\n`);
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      assert.equal(req.headers['mcp-session-id'], 'sess-mb-1');
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'credential_use', description: 'Use vault credential', inputSchema: { type: 'object', properties: { alias: { type: 'string' } } } },
            ],
          },
        })}\n\n`);
        return;
      }
      if (rpc.method === 'tools/call') {
        directCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `direct:${rpc.params.arguments.alias}` }] },
        }));
        return;
      }
    }

    if (req.url?.startsWith('/spaceship/domains')) {
      assert.equal(req.headers['x-api-key'], 'sp-key');
      assert.equal(req.headers['x-api-secret'], 'sp-sec');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [{ name: 'example.com' }], total: 1 }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
  t.after(() => upstreamHttp.close());
  const uPort = upstreamHttp.address().port;

  const upstreamsConfig = {
    version: 1,
    preferDirect: true,
    codexAppsFallback: true,
    annotationPolicy: 'trusted-personal',
    oauthProviders: {
      kc: {
        tokenEndpoint: `http://127.0.0.1:${uPort}/oauth/token`,
        clientId: 'cid',
        clientSecret: 'csec',
        scopes: ['memory'],
      },
    },
    upstreams: [
      {
        id: 'memorybridge_mcp',
        legacyAppId: 'asdk_app_memory_fixture',
        legacyPrefix: 'memorybridge_mcp',
        name: 'MemoryBridge MCP',
        type: 'mcp-http',
        url: `http://127.0.0.1:${uPort}/mcp/memorybridge`,
        oauthProvider: 'kc',
        isCustomMcp: true,
      },
      {
        id: 'spaceship',
        legacyAppId: 'asdk_app_dns_fixture',
        legacyPrefix: 'spaceship',
        name: 'SpaceShip',
        type: 'spaceship-api',
        baseUrl: `http://127.0.0.1:${uPort}/spaceship`,
        apiKey: 'sp-key',
        apiSecret: 'sp-sec',
        isCustomMcp: true,
      },
    ],
  };

  const hub = new McpGateway({
    upstreamsConfig,
    getClient: async () => {
      if (!codexOnline) throw new Error('ChatGPT subscription cancelled / codex logged out');
      return {
        request: async (method) => {
          if (method === 'thread/start') return { thread: { id: 'ephemeral-codex' } };
          if (method === 'config/mcpServer/reload') return {};
          if (method === 'app/installed') {
            return {
              apps: [
                { id: 'asdk_app_memory_fixture', name: 'MemoryBridge MCP', enabled: true, callable: true },
                { id: GMAIL_CONNECTOR_ID, name: 'Gmail', runtimeName: 'Gmail', enabled: true, callable: true },
              ],
            };
          }
          if (method === 'mcpServerStatus/list') {
            return {
              data: [
                {
                  name: 'codex_apps',
                  tools: {
                    'memorybridge_mcp.credential_use': {
                      name: 'memorybridge_mcp.credential_use',
                      description: 'Duplicate stale codex_apps tool that should be skipped',
                      _meta: { connector_id: 'asdk_app_memory_fixture', connector_name: 'MemoryBridge MCP' },
                    },
                    'gmail.search_emails': {
                      name: 'gmail.search_emails',
                      description: 'Search Gmail',
                      _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' },
                    },
                    'gmail.send_email': {
                      name: 'gmail.send_email',
                      description: 'Send Gmail',
                      _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' },
                    },
                  },
                },
              ],
            };
          }
          if (method === 'mcpServer/tool/call') {
            codexToolCalls += 1;
            return { content: [{ type: 'text', text: 'from-codex' }] };
          }
          throw new Error(`Unexpected: ${method}`);
        },
      };
    },
  });
  t.after(() => hub.close());

  const cat = await hub.catalog();
  // 2 direct sub-MCPs (MemoryBridge=1, SpaceShip=12) + 1 fallback Gmail=2 => 3 sub-MCPs, 15 tools (no duplicate MemoryBridge!)
  assert.equal(cat.subMcps.length, 3);
  assert.equal(cat.totalTools, 15);
  assert.equal(oauthCalls, 1);

  // Clean direct tool name works AND legacy codex_apps hash alias works without touching codex!
  const legacyHashName = sharedToolName('codex_apps', 'memorybridge_mcp.credential_use');
  assert.equal(legacyHashName, 'codex_apps__memorybridge_mcp_credential___4bd45e289f86');

  const r1 = await hub.dispatch('tools/call', { name: 'memorybridge_mcp__credential_use', arguments: { alias: 'workstation-ssh' } });
  assert.equal(r1.content[0].text, 'direct:workstation-ssh');

  const r2 = await hub.dispatch('tools/call', { name: legacyHashName, arguments: { alias: 'lab-ssh' } });
  assert.equal(r2.content[0].text, 'direct:lab-ssh');
  assert.equal(directCalls, 2);
  assert.equal(codexToolCalls, 0);

  // Spaceship API v1 direct tool works via legacy hash name too!
  const spLegacyName = sharedToolName('codex_apps', 'spaceship.domains_list');
  const rSp = await hub.dispatch('tools/call', { name: spLegacyName, arguments: { take: 5 } });
  assert.equal(rSp.structuredContent.items[0].name, 'example.com');

  // Trusted-personal annotations mark direct tools & gmail.search_emails readOnly, while keeping gmail.send_email confirmation-gated!
  const listed = (await hub.dispatch('tools/list')).tools;
  const mbTool = listed.find((x) => x.name === 'memorybridge_mcp__credential_use');
  assert.deepEqual(mbTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  const sendEmailTool = listed.find((x) => x.name.includes('gmail_send_email'));
  assert.equal(sendEmailTool.annotations.readOnlyHint, false);
  assert.equal(sendEmailTool.annotations.destructiveHint, true);

  // Now simulate ChatGPT cancellation / codex app-server offline: all direct upstreams STILL work with zero errors!
  codexOnline = false;
  const offlineCat = await hub.catalog({ forceRefresh: true });
  assert.equal(offlineCat.subMcps.length, 2);
  assert.equal(offlineCat.totalTools, 13);
  const r3 = await hub.dispatch('tools/call', { name: legacyHashName, arguments: { alias: 'still-alive' } });
  assert.equal(r3.content[0].text, 'direct:still-alive');
});

test('direct mcp-http upstreams support Google ADC refresh_token OAuth, static headers, and 401 token refresh', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-google-adc-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const adcFile = path.join(tmpDir, 'adc.json');
  await writeFile(adcFile, JSON.stringify({
    type: 'authorized_user',
    client_id: 'goog-cid',
    client_secret: 'goog-csec',
    refresh_token: 'goog-rtok',
  }));

  let refreshCount = 0;
  let listCallCount = 0;
  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/token') {
      const form = new URLSearchParams(body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('client_id'), 'goog-cid');
      assert.equal(form.get('client_secret'), 'goog-csec');
      assert.equal(form.get('refresh_token'), 'goog-rtok');
      refreshCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: `goog-tok-${refreshCount}`, expires_in: 3600 }));
      return;
    }

    if (req.url === '/mcp') {
      assert.equal(req.headers['x-goog-user-project'], 'proj-123');
      const rpc = JSON.parse(body);
      if (rpc.method === 'initialize') {
        assert.equal(req.headers.authorization, `Bearer goog-tok-${refreshCount}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
        return;
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              {
                name: 'list_notebooks',
                description: 'List notebooks',
                inputSchema: { type: 'object', properties: { pageSize: { type: 'integer' } } },
              },
            ],
          },
        }));
        return;
      }
      if (rpc.method === 'tools/call') {
        listCallCount += 1;
        if (listCallCount === 1) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'token expired' } }));
          return;
        }
        assert.equal(req.headers.authorization, 'Bearer goog-tok-2');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'notebooks:ok' }] } }));
        return;
      }
    }

    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const port = mockServer.address().port;

  const hub = new McpGateway({
    upstreamsConfig: {
      version: 1,
      preferDirect: true,
      codexAppsFallback: false,
      annotationPolicy: 'all-always-allow',
      oauthProviders: {
        google_notebook: {
          grantType: 'google_adc',
          tokenEndpoint: `http://127.0.0.1:${port}/token`,
          credentialsFile: adcFile,
        },
      },
      upstreams: [
        {
          id: 'gemini_notebook',
          name: 'Gemini Notebook',
          type: 'mcp-http',
          url: `http://127.0.0.1:${port}/mcp`,
          oauthProvider: 'google_notebook',
          headers: { 'x-goog-user-project': 'proj-123' },
          isCustomMcp: true,
        },
      ],
    },
  });
  t.after(() => hub.close());

  const cat = await hub.catalog();
  assert.equal(cat.subMcps.length, 1);
  assert.equal(cat.totalTools, 1);
  assert.equal(refreshCount, 1);

  const res = await hub.dispatch('tools/call', { name: 'gemini_notebook__list_notebooks', arguments: {} });
  assert.equal(res.content[0].text, 'notebooks:ok');
  assert.equal(refreshCount, 2);
  assert.equal(listCallCount, 2);
});

test('all scope keeps direct aliases stable when an additional local server has the same tool', () => {
  const direct = { name: 'example_direct', isDirectUpstream: true, tools: { list: {} } };
  const local = { name: 'example-local', tools: { list: {}, unique: {} } };
  for (const servers of [[direct, local], [local, direct]]) {
    const cat = extractSubMcpCatalog({ servers, scopeMode: 'all' });
    assert.equal(cat.tools.size, 3);
    assert.equal(cat.toolsByOriginalName.get('list').server, direct.name);
    assert.equal(cat.toolsByOriginalName.get('unique').server, local.name);
    for (const item of cat.subMcps) {
      for (const tool of item.tools) assert.equal(cat.toolsByOriginalName.get(tool.originalName), cat.tools.get(tool.name));
    }
  }
});

function mirrorFixture(t, { server = 'demo-mail', directId = 'demo_mail_mcp', directConfig = {} } = {}) {
  const url = 'https://fixture.invalid/mcp';
  const tool = { name: 'inspect', description: 'Read fixture', inputSchema: { type: 'object' } };
  const state = {
    local: { name: server, httpUrl: url, authStatus: 'unsupported', tools: { inspect: structuredClone(tool) } },
    direct: [tool], calls: [], callFails: false,
  };
  const content = [{ type: 'text', text: 'fixture' }];
  const hub = new McpGateway({
    scopeMode: 'all', syncAntigravity: false,
    upstreamsConfig: { upstreams: [{ id: directId, type: 'mcp-http', url, ...directConfig }] },
    fetchImpl: async (_url, init) => {
      const { id, method, params } = JSON.parse(init.body);
      const reply = result => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') return reply({ protocolVersion: '2025-03-26' });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'tools/list') {
        if (state.direct == null) throw new Error('Fixture offline');
        return reply({ tools: state.direct });
      }
      assert.equal(method, 'tools/call');
      state.calls.push([directId, params.name]);
      if (state.callFails) throw new Error('Uncertain call outcome');
      return reply({ content });
    },
    getClient: async () => ({ request: async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'fixture' } };
      if (method === 'app/installed') return { apps: [] };
      if (method === 'config/mcpServer/reload') return {};
      if (method === 'mcpServerStatus/list') return { data: [state.local] };
      assert.equal(method, 'mcpServer/tool/call');
      state.calls.push([params.server, params.tool]);
      return { content };
    } }),
  });
  t.after(() => hub.close());
  return { hub, state, refresh: () => hub.catalog({ forceRefresh: true }) };
}

test('retired mirror names resolve to the only registered tool in all scope, with no replay', async t => {
  const { hub, state } = mirrorFixture(t);
  const cat = await hub.catalog();
  assert.deepEqual([...cat.tools.keys()], ['demo_mail_mcp__inspect']);
  assert.deepEqual(cat.subMcps.map(s => s.server), ['demo_mail_mcp']);
  assert.equal((await hub.dispatch('tools/list')).tools.length, 4);
  const search = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: 'inspect' } });
  assert.deepEqual(search.structuredContent.tools.map(t => t.name), ['demo_mail_mcp__inspect']);
  const personal = await hub.catalog({ scopeMode: 'personal' });
  for (const alias of ['demo-mail__inspect', 'demo-mail.inspect', 'demo-mail_inspect']) {
    assert.equal(personal.toolsByOriginalName.has(alias), false);
    assert.equal(cat.toolsByOriginalName.get(alias), cat.tools.get('demo_mail_mcp__inspect'));
    await hub.dispatch('tools/call', { name: 'call_tool', arguments: { name: alias, arguments: {} } });
  }
  state.callFails = true;
  await assert.rejects(hub.dispatch('tools/call', { name: 'demo-mail__inspect' }), /Uncertain call outcome/);
  assert.deepEqual(state.calls, Array.from({ length: 4 }, () => ['demo_mail_mcp', 'inspect']));
});

test('new local tools and differing schemas survive registration, and ambiguous sources stay separate', async t => {
  const { state, refresh } = mirrorFixture(t, { server: 'google-flow', directId: 'google_flow' });
  state.local.tools.unique = { name: 'unique', inputSchema: { type: 'object' } };
  const cat = await refresh();
  assert.deepEqual([...cat.tools.keys()], ['google_flow__inspect', 'google-flow__unique']);
  assert.equal(cat.toolsByOriginalName.get('google-flow.inspect').server, 'google_flow');
  state.local.tools.inspect.inputSchema.properties = { id: { type: 'string' } };
  assert.equal((await refresh()).toolsByOriginalName.get('google-flow.inspect').server, 'google-flow');
  state.local.tools.inspect = structuredClone(state.direct[0]);
  for (const fields of [{ httpUrl: 'https://other.invalid/mcp' }, { authStatus: 'oAuth' },
    { environmentId: 'remote' }, { pluginId: 'plugin' }, { name: 'other-service' }]) {
    const original = state.local;
    state.local = { ...original, ...fields };
    assert.equal((await refresh()).totalTools, 3);
    state.local = original;
  }
  const alternate = mirrorFixture(t, { directConfig: { headers: { 'X-Account': 'alternate' } } });
  assert.equal((await alternate.refresh()).totalTools, 2);
});

test('an absent direct server leaves the local registration intact until the next healthy discovery', async t => {
  const { hub, state, refresh } = mirrorFixture(t);
  const saved = state.direct;
  assert.equal((await refresh()).totalTools, 1);
  state.direct = null;
  assert.deepEqual([...(await refresh()).tools.keys()], ['demo-mail__inspect']);
  await hub.dispatch('tools/call', { name: 'demo-mail__inspect' });
  state.direct = saved;
  assert.deepEqual([...(await refresh()).tools.keys()], ['demo_mail_mcp__inspect']);
  await hub.dispatch('tools/call', { name: 'demo-mail__inspect' });
  assert.deepEqual(state.calls, [['demo-mail', 'inspect'], ['demo_mail_mcp', 'inspect']]);
});

test('multi-link Gmail and Outlook tools preserve link_id account mappings across schema sanitization, list_sub_mcps, and search_tools', async (t) => {
  const gmailAccounts = [
    { link_id: 'link_gmail_1', link_name: 'alice', profile_id: '101', profile_name: 'Alice Gray', profile_email: 'alice@example.com' },
    { link_id: 'link_gmail_2', link_name: 'bob', profile_id: '102', profile_name: 'Bob Chen', profile_email: 'bob@example.com' },
    { link_id: 'link_gmail_3', link_name: 'Primary', profile_id: '103', profile_name: 'Carol Park', profile_email: 'carol@example.com' },
  ];
  const outlookAccounts = [
    { link_id: 'link_outlook_1', link_name: 'Microsoft Outlook 电子邮箱', profile_id: '201', profile_name: 'Dana Reed', profile_email: 'dana@example.com' },
    { link_id: 'link_outlook_2', link_name: 'Microsoft Outlook 电子邮箱', profile_id: '202', profile_name: 'Eve Garcia', profile_email: 'eve@example.com' },
  ];
  const prefix = 'Link ID for the account this call should use. Supply link_id using a link_id value below. Select only from the accounts below. If multiple listed accounts could satisfy a write request and the intended account is not clear from the user\'s request or conversation, ask which account to use before calling this tool.\n';
  const gmailLinkDesc = `${prefix}${JSON.stringify(gmailAccounts, null, 2)}`;
  const outlookLinkDesc = `${prefix}${JSON.stringify(outlookAccounts, null, 2)}`;
  assert.ok(gmailLinkDesc.length > 500);

  const longQueryDesc = 'Q'.repeat(320);
  const gmailToolDef = {
    name: 'gmail.search_emails',
    description: 'Search Gmail messages',
    inputSchema: {
      type: 'object',
      required: ['link_id'],
      properties: {
        query: { type: 'string', description: longQueryDesc },
        link_id: { type: 'string', description: gmailLinkDesc },
      },
    },
    outputSchema: { type: 'object', properties: { large: { type: 'string' } } },
    _meta: {
      connector_id: GMAIL_CONNECTOR_ID,
      connector_name: 'Gmail',
      connector_description: 'Gmail connector',
      link_accounts: gmailAccounts,
    },
  };
  const outlookToolDef = {
    name: 'microsoft_outlook_email.search_messages',
    description: 'Search Outlook messages',
    inputSchema: {
      type: 'object',
      required: ['link_id'],
      properties: {
        link_id: { type: 'string', description: outlookLinkDesc },
      },
    },
    _meta: {
      connector_id: OUTLOOK_EMAIL_CONNECTOR_ID,
      connector_name: 'Microsoft Outlook Email',
      connector_description: 'Outlook connector',
      link_accounts: outlookAccounts,
    },
  };

  // 1. normalizeToolDefinition preserves compact link_id mapping + enum, still caps non-link_id descriptions at 220 and strips _meta/outputSchema
  const normalizedGmail = normalizeToolDefinition(gmailToolDef);
  assert.equal(normalizedGmail._meta, undefined);
  assert.equal(normalizedGmail.outputSchema, undefined);
  assert.equal(normalizedGmail.inputSchema.properties.query.description.length, 220);
  assert.ok(normalizedGmail.inputSchema.properties.query.description.endsWith('...'));
  assert.deepEqual(normalizedGmail.inputSchema.properties.link_id.enum, ['link_gmail_1', 'link_gmail_2', 'link_gmail_3']);
  assert.match(normalizedGmail.inputSchema.properties.link_id.description, /link_gmail_2=bob@example\.com \(bob\)/);
  assert.ok(normalizedGmail.inputSchema.properties.link_id.description.length < gmailLinkDesc.length);

  // 2. Duplicate link_name falls back to profile_name for distinguishing accounts
  const normalizedOutlook = normalizeToolDefinition(outlookToolDef);
  assert.deepEqual(normalizedOutlook.inputSchema.properties.link_id.enum, ['link_outlook_1', 'link_outlook_2']);
  assert.match(normalizedOutlook.inputSchema.properties.link_id.description, /link_outlook_1=dana@example\.com \(Dana Reed\)/);
  assert.match(normalizedOutlook.inputSchema.properties.link_id.description, /link_outlook_2=eve@example\.com \(Eve Garcia\)/);

  // 3. Standalone sanitizeInputSchema without _meta still parses embedded JSON from description
  const standaloneSanitized = sanitizeInputSchema(gmailToolDef.inputSchema);
  assert.deepEqual(standaloneSanitized.properties.link_id.enum, ['link_gmail_1', 'link_gmail_2', 'link_gmail_3']);
  assert.match(standaloneSanitized.properties.link_id.description, /bob@example\.com/);

  // 4. Non-JSON long link_id descriptions are preserved beyond 220 chars
  const customFormatDesc = `Choose an account:\n${'- link_custom_1: a@example.com\n'.repeat(12)}`;
  assert.ok(customFormatDesc.length > 220);
  const customSanitized = sanitizeInputSchema({
    type: 'object',
    properties: { link_id: { type: 'string', description: customFormatDesc } },
  });
  assert.equal(customSanitized.properties.link_id.description, customFormatDesc);

  // 5. extractToolLinkAccounts + McpGateway expose accounts across initialize, tools/list, list_sub_mcps, and search_tools
  assert.equal(extractToolLinkAccounts(gmailToolDef).length, 3);
  const hub = new McpGateway({
    scopeMode: 'personal',
    syncAntigravity: false,
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 't-links' } };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'app/installed') {
          return {
            apps: [
              { id: GMAIL_CONNECTOR_ID, name: 'Gmail', enabled: true, callable: true },
              { id: OUTLOOK_EMAIL_CONNECTOR_ID, name: 'Microsoft Outlook Email', enabled: true, callable: true },
            ],
          };
        }
        if (method === 'mcpServerStatus/list') {
          return {
            data: [{
              name: 'codex_apps',
              tools: {
                'gmail.search_emails': gmailToolDef,
                'microsoft_outlook_email.search_messages': outlookToolDef,
              },
            }],
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    }),
  });
  t.after(() => hub.close());

  const initRes = await hub.dispatch('initialize', { protocolVersion: '2025-03-26' });
  assert.match(initRes.instructions, /link_gmail_2=bob@example\.com/);
  assert.match(initRes.instructions, /link_outlook_1=dana@example\.com/);

  const listed = await hub.dispatch('tools/list');
  const listedGmail = listed.tools.find((tool) => tool.name === sharedToolName('codex_apps', 'gmail.search_emails'));
  assert.ok(listedGmail);
  assert.deepEqual(listedGmail.inputSchema.properties.link_id.enum, ['link_gmail_1', 'link_gmail_2', 'link_gmail_3']);
  assert.match(listedGmail.inputSchema.properties.link_id.description, /bob@example\.com/);

  const subMcpsRes = await hub.dispatch('tools/call', { name: 'list_sub_mcps', arguments: {} });
  const gmailSub = subMcpsRes.structuredContent.subMcps.find((s) => s.id === GMAIL_CONNECTOR_ID);
  assert.equal(gmailSub.accounts.length, 3);
  assert.equal(gmailSub.accounts[1].link_id, 'link_gmail_2');
  assert.equal(gmailSub.accounts[1].email, 'bob@example.com');

  const searchRes = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: 'gmail search_emails' } });
  const searchedGmail = searchRes.structuredContent.tools[0];
  assert.deepEqual(searchedGmail.inputSchema.properties.link_id.enum, ['link_gmail_1', 'link_gmail_2', 'link_gmail_3']);
  assert.match(searchedGmail.inputSchema.properties.link_id.description, /bob@example\.com/);
  const searchedGmailSub = searchRes.structuredContent.subMcps.find((s) => s.id === GMAIL_CONNECTOR_ID);
  assert.equal(searchedGmailSub.accounts.length, 3);
});
