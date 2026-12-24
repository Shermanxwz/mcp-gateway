// An offline MCP server for the quick start.
import readline from 'node:readline';
const messages = readline.createInterface({ input: process.stdin });
for await (const line of messages) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' },
  };
  if (method === 'tools/list') result = { tools: [{
    name: 'echo', description: 'Echo a string locally', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  }] };
  if (method === 'tools/call' && params.name === 'echo') {
    const text = String(params.arguments.text);
    result = { content: [{ type: 'text', text }], structuredContent: { text } };
  }
  const body = result ? { result } : { error: { code: -32601, message: 'Unknown method' } };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
}
