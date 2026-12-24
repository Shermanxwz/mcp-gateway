#!/usr/bin/env node
import { runStdioMcpServer, runHttpMcpServer } from '../src/hub.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('mcp-gateway [--upstreams-config FILE] [--http --host HOST --port PORT --oauth-config FILE] [--scope=all]');
  process.exit(0);
}
const scopeArg = args.find((a) => a.startsWith('--scope='));
const scopeMode = scopeArg
  ? scopeArg.split('=')[1]
  : (args.includes('--all') ? 'all' : (process.env.MCP_GATEWAY_SCOPE || 'personal'));

const isHttp = args.includes('--http') || process.env.MCP_GATEWAY_TRANSPORT === 'http';
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : Number(process.env.MCP_GATEWAY_PORT || 43120);
const hostIdx = args.indexOf('--host');
const host = hostIdx >= 0 && args[hostIdx + 1] ? args[hostIdx + 1] : (process.env.MCP_GATEWAY_HOST || '127.0.0.1');
const oauthIdx = args.indexOf('--oauth-config');
const oauthConfigPath = oauthIdx >= 0 && args[oauthIdx + 1] ? args[oauthIdx + 1] : (process.env.MCP_GATEWAY_OAUTH_CONFIG || '');
const upstreamsIdx = args.indexOf('--upstreams-config');
const upstreamsConfigPath = upstreamsIdx >= 0 && args[upstreamsIdx + 1]
  ? args[upstreamsIdx + 1]
  : (process.env.MCP_GATEWAY_UPSTREAMS_CONFIG || '');

if (isHttp) {
  void runHttpMcpServer({ host, port, scopeMode, oauthConfigPath, upstreamsConfigPath });
} else {
  void runStdioMcpServer({ scopeMode, upstreamsConfigPath });
}
