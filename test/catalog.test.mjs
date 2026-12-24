import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMcpPages, findMcpServer } from '../src/mcp-catalog.js';
import { McpGateway } from '../src/hub.mjs';

test('catalog consumers reject broken pages and cyclic cursors instead of reporting partial results', async () => {
  await assert.rejects(collectMcpPages(() => ({})), /Invalid MCP catalog page/);
  await assert.rejects(collectMcpPages(() => ({ data: [], nextCursor: 7 })), /cursor/);
  const cursors = ['one', 'two', 'one'];
  await assert.rejects(collectMcpPages(() => ({ data: [{}], nextCursor: cursors.shift() })), /repeated/);
  assert.equal(cursors.length, 0);
});

test('inventory finds a server beyond 20 pages and 1,000 records, stopping as soon as it is found', async () => {
  let calls = 0;
  const result = await findMcpServer(({ cursor = '0' }) => {
    calls++;
    const offset = Number(cursor);
    return {
      data: Array.from({ length: 50 }, (_, i) => ({ name: 'local' + (offset + i) })),
      nextCursor: String(offset + 50),
    };
  }, 'local1210');
  assert.equal(result.name, 'local1210');
  assert.equal(calls, 25);
});

const toolName = n => 'inspect_' + String(n).padStart(5, '0');
const hubs = [['standalone', McpGateway]];
for (const [kind, Hub] of hubs) {
  test(kind + ' enumerates, searches and invokes the last of 12,345 simulated direct tools', async t => {
    const total = 12_345;
    let upstreamPages = 0;
    const invoked = [];
    const fetchImpl = async (url, init) => {
      const { id, method, params } = JSON.parse(init.body);
      const reply = result => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') return reply({ protocolVersion: '2025-03-26' });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'tools/call') {
        invoked.push(params.name);
        return reply({ content: [{ type: 'text', text: params.name }] });
      }
      assert.equal(method, 'tools/list');
      upstreamPages++;
      const start = Number(params.cursor ?? 0);
      const end = Math.min(total, start + 100);
      return reply({
        tools: Array.from({ length: end - start }, (_, i) => ({
          name: toolName(start + i), inputSchema: { type: 'object' },
        })),
        nextCursor: end < total ? String(end) : null,
      });
    };
    const hub = new Hub({
      scopeMode: 'all', syncAntigravity: false, fetchImpl, refreshTtlMs: 120_000,
      upstreamsConfig: { codexAppsFallback: false,
        upstreams: [{ id: 'fixture', name: 'Fixture', type: 'mcp-http', url: 'https://fixture.invalid/mcp' }] },
      getClient: async () => { throw new Error('Unexpected external client'); },
    });
    t.after(() => hub.close());
    let pages = 0;
    const listed = await collectMcpPages(page => {
      pages++;
      return hub.dispatch('tools/list', page);
    }, 'tools');
    assert.equal(upstreamPages, 124);
    assert.equal(pages, 42);
    assert.equal(listed.length, total + 3);
    const names = new Set(listed.map(tool => tool.name));
    assert.equal(names.size, listed.length);
    assert.equal(listed.find(tool => tool.name === 'search_tools').inputSchema.properties.limit.maximum, undefined);
    const search = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: '', limit: total } });
    const { tools, nextOffset } = search.structuredContent;
    assert.equal(tools.length, total);
    assert.equal(nextOffset, null);
    assert.ok(tools.every(tool => names.has(tool.name)));
    const last = tools.find(tool => tool.originalName === 'fixture.' + toolName(total - 1));
    assert.ok(last);
    await hub.dispatch('tools/call', { name: 'call_tool', arguments: { name: last.name, arguments: {} } });
    assert.deepEqual(invoked, [toolName(total - 1)]);
  });
}

for (const [kind, Hub] of hubs) {
  test(kind + ' discovers all 125 account pages and permits a search larger than 50 results', async t => {
    let pages = 0;
    const request = async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'local-test' } };
      if (method === 'config/mcpServer/reload') return {};
      if (method === 'app/installed') return { apps: [] };
      assert.equal(method, 'mcpServerStatus/list');
      assert.equal(params.threadId, 'local-test');
      const i = Number(params.cursor ?? 0);
      pages++;
      return {
        data: [{ name: 'local' + i, tools: { [toolName(i)]: { inputSchema: { type: 'object' } } } }],
        nextCursor: i < 124 ? String(i + 1) : null,
      };
    };
    let dispatch;

      const hub = new Hub({ scopeMode: 'all', syncAntigravity: false, getClient: async () => ({ request }) });
      t.after(() => hub.close());
      dispatch = hub.dispatch.bind(hub);

    const search = args => dispatch('tools/call', { name: 'search_tools', arguments: { query: '', ...args } });
    const { structuredContent: result } = await search({ limit: 125 });
    assert.equal(pages, 125);
    assert.equal(result.tools.length, 125);
    assert.equal(result.nextOffset, null);
    assert.ok(result.tools.some(tool => tool.originalName.endsWith(toolName(124))));
    await assert.rejects(search({ limit: -1 }), /Invalid tool search/);
    await assert.rejects(search({ offset: 0.5 }), /Invalid tool search/);
  });
}
