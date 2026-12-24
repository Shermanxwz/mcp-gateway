import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { McpGateway, runHttpMcpServer } from '../src/hub.mjs';
import { RestUpstream, StdioUpstream } from '../src/portable-upstreams.mjs';

test('a fresh gateway answers over stdio with no external account or backend', () => {
  const run = spawnSync(process.execPath, ['bin/mcp-gateway.mjs'], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }) + '\n',
    encoding: 'utf8', timeout: 5000, env: { NODE_TEST_CONTEXT: 'fixture' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).result.tools.map(t => t.name), ['list_sub_mcps', 'search_tools', 'call_tool']);
});

test('non-loopback HTTP requires explicit authentication', async () => {
  await assert.rejects(runHttpMcpServer({ host: '0.0.0.0', port: 0 }), /authentication/);
});

test('REST and local stdio coexist, retain structured results and support pagination', async t => {
  const local = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id == null) return;
      let result;
      if (method === 'initialize') result = {protocolVersion: params.protocolVersion, capabilities:{tools:{}}};
      if (method === 'tools/list') result = params.cursor ? {tools:[{name:'echo',inputSchema:{type:'object'}}]}
        : {tools:[{name:'status',inputSchema:{type:'object'}}],nextCursor:'more'};
      if (method === 'tools/call') result = {content:[],structuredContent:params.arguments};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });`;
  const inputs = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
  const urls = [];
  const hub = new McpGateway({
    upstreamsConfig: { upstreams: [
      { id: 'notes', type: 'rest', baseUrl: 'https://api.example.com/', tools: [
        { name: 'find', path: '/find', inputSchema: inputs },
        { name: 'save', path: '/save', method: 'POST', inputSchema: inputs },
      ] },
      { id: 'worker', type: 'mcp-stdio', command: process.execPath, args: ['-e', local] },
    ] },
    fetchImpl: async (url, options) => {
      urls.push(String(url));
      assert.equal(options.redirect, 'error');
      return Response.json({ query: options.body ? JSON.parse(options.body).q : url.searchParams.get('q') });
    },
  });
  t.after(() => hub.close());
  const list = await hub.dispatch('tools/list');
  assert.ok(list.tools.some(t => t.name === 'worker__echo'));
  const call = (name, args) => hub.dispatch('tools/call', { name, arguments: args });
  assert.deepEqual((await call('notes__find', { q: 'a & b' })).structuredContent, { query: 'a & b' });
  assert.deepEqual((await call('notes__save', { q: 'x' })).structuredContent, { query: 'x' });
  assert.deepEqual((await call('worker__echo', { value: 9 })).structuredContent, { value: 9 });
  assert.deepEqual(urls, ['https://api.example.com/find?q=a+%26+b', 'https://api.example.com/save']);
});

test('REST mappings reject foreign origins, missing credentials and undeclared parameters', async () => {
  const baseUrl = 'https://api.example.com/';
  assert.throws(() => new RestUpstream({ baseUrl, tools: [{ name: 'a', path: '//outside.example/' }] }), /mapping/);
  const rest = new RestUpstream({ baseUrl, bearerTokenEnvVar: 'EXAMPLE_UNSET_BEARER',
    tools: [{ name: 'read', path: '/' }] }, { fetchImpl: assert.fail });
  await assert.rejects(rest.callTool('read', { path: '/different' }), /Unexpected/);
  await assert.rejects(rest.callTool('read'), /credential unavailable/);
});

test('local failures and cancellation reject pending calls without restarting a tool', async () => {
  const client = new StdioUpstream({ command: '/nonexistent/example-mcp', timeoutMs: 1000 });
  await assert.rejects(client.listTools(), /disconnected|unavailable/);
  await client.close();
  const aborted = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(client.callTool('read', {}, { signal: aborted }), /cancelled/);
});

test('the documented demo works from a checkout with no dependencies', () => {
  const request = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'demo__echo', arguments: { text: 'hello' } } };
  const run = spawnSync(process.execPath, ['bin/mcp-gateway.mjs', '--upstreams-config', 'examples/demo.json'], {
    input: JSON.stringify(request) + '\n', timeout: 8000, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).result.structuredContent, { text: 'hello' });
});
