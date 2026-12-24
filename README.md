# mcp-gateway

[简体中文](README.zh-CN.md) · [Offline example](examples/demo.json) · MIT

**A universal MCP gateway for multiple upstreams, with zero npm dependencies.** A client
can list services, search a combined catalog and invoke a tool on a remote MCP
server, local process or REST API. ChatGPT and Codex app connectors are optional.
Node.js 22.12+ is sufficient for the gateway and the included example.

```text
Stdio  ──────────┐                    ┌─ Streamable HTTP MCP + OAuth
Streamable HTTP ─┼── mcp-gateway ─────┼─ local Stdio MCP
Legacy SSE ──────┘                    ├─ fixed REST mappings / Spaceship API
                                      └─ optional Codex app connectors
```

## First call in a clean checkout

Run from the repository root. This example starts a local echo tool. It needs
no accounts, credentials or network.

```sh
node --test
echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"demo__echo","arguments":{"text":"hello"}}}' |
  node bin/mcp-gateway.mjs --upstreams-config examples/demo.json
```

The reply includes `structuredContent` with `{"text":"hello"}`. To use an HTTP
client, run `node bin/mcp-gateway.mjs --http --upstreams-config examples/demo.json`.
Connect to `http://127.0.0.1:43120/mcp` or `/mcp/sse` for legacy SSE. Install the
CLI from this directory with `npm install -g .` to use the `mcp-gateway` name.

## Route tools

| Operation | Use |
| --- | --- |
| `list_sub_mcps` | Inspect connected services, route types, instructions and available tools. Pass `refresh: true` to refresh. |
| `search_tools` | Filter by `query` and walk large results with `offset` and `limit`. |
| `call_tool` | Supply the discovered `name` and `arguments`. Direct calls such as `demo__echo` are also supported. |
| `tools/list` | Follow opaque `nextCursor` values for pages of 300 upstream tools. The first page also carries the three discovery helpers. Restart at page one after a catalog change. |

## Configure upstreams

Pass a private JSON file with `--upstreams-config` or `MCP_GATEWAY_UPSTREAMS_CONFIG`.
This sample illustrates three independent routes. Replace the example endpoints
and restrict access to the configuration file.

```json
{
  "codexAppsFallback": false,
  "upstreams": [
    {"id":"docs","type":"mcp-http","url":"https://docs.example.com/mcp","bearerTokenEnvVar":"DOCS_TOKEN"},
    {"id":"demo","type":"mcp-stdio","command":"node","args":["examples/local.mjs"]},
    {"id":"inventory","type":"rest","baseUrl":"https://api.example.com/","tools":[
      {"name":"lookup","path":"/items","method":"GET","inputSchema":{
        "type":"object","properties":{"sku":{"type":"string"}},"required":["sku"]
      }}
    ]}
  ]
}
```

- **REST** uses configured paths and methods. GET and DELETE take scalar query
  values. POST, PUT and PATCH use JSON bodies. Redirects and cross-origin mappings
  are rejected. Stdio starts the configured executable without a shell and passes
  only `PATH` and explicitly configured `env` values. Use absolute paths in services.
- **Upstream OAuth 2.0** uses an `oauthProviders` object keyed by provider name.
  Reference a key with `oauthProvider` on an HTTP or REST entry. Set `grantType`
  to `client_credentials` with `tokenEndpoint`, `clientId`, `clientSecret` and
  optional `scopes`, or `refresh_token` with a refresh token or `credentialsFile`.
  Keep these values in a restricted configuration outside the checkout.
- **Inbound authentication** is independent. The listener defaults to loopback.
  For remote use, set `MCP_GATEWAY_TOKEN` or provide an introspection configuration
  with `--oauth-config`. Set `MCP_GATEWAY_PUBLIC_BASE_URL` to the external prefix.
  [Deployment files](deploy) include a service, an Nginx template and an optional
  Keycloak helper for the MemoryBridge realm. Review the realm and client scope
  changes before provisioning.
- **App connectors** require a configured Codex CLI. Set `codexAppsFallback` to
  `true` or use `MCP_GATEWAY_CODEX_APPS=1` when the file omits it. Use
  `MCP_GATEWAY_CODEX_BIN` to select the executable. Installed-app permissions
  govern access. `MCP_GATEWAY_ACCOUNT_APP_IDS` adds comma-separated connector IDs
  or `mcp:server` entries to the personal scope. Use `--scope=all` only for the
  broader authorized catalog.

## Related projects

Use [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) for memory and
device control, [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp)
for shared browsing, [google-flow-mcp](https://github.com/Shermanxwz/google-flow-mcp)
for media workflows and [google-ultra-mcp](https://github.com/Shermanxwz/google-ultra-mcp)
for cloud and Colab tools. [agent-web](https://github.com/Shermanxwz/agent-web)
can use the combined endpoint.
