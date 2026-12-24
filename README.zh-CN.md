# mcp-gateway

[English](README.md) · [可离线运行的配置](examples/demo.json) · MIT

**零 npm 依赖的通用多上游 MCP 网关**。一个入口连接远端 Streamable HTTP MCP、
本机 Stdio MCP、REST API 和可选的 ChatGPT / Codex 应用连接器。
客户端可以选择 Stdio、Streamable HTTP 或旧版 SSE。只使用直连上游时无需登录 Codex。

## 从本地回声工具开始

在仓库根目录使用 Node.js 22.12 或更高版本执行。

```sh
node --test
echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"demo__echo","arguments":{"text":"hello"}}}' |
  node bin/mcp-gateway.mjs --upstreams-config examples/demo.json
```

返回的 `structuredContent` 中应有 `{"text":"hello"}`。加上 `--http` 启动常驻服务后，
将客户端指向 `http://127.0.0.1:43120/mcp`。旧版 SSE 客户端连接 `/mcp/sse`。

## 工具发现与调用

1. `list_sub_mcps` 返回子服务、路由、说明和工具列表。传入 `refresh: true` 可刷新。
2. `search_tools` 支持关键词与 `offset`、`limit` 分页。
3. `call_tool` 接收工具名 `name` 和参数对象 `arguments`，也能直接调用已发布的工具名。
4. `tools/list` 每页最多返回 300 个上游工具，首页另有三个辅助工具。使用返回的
   `nextCursor` 获取下一页，目录变化导致游标失效时从首页重新读取。

## 配置上游和认证

通过 `MCP_GATEWAY_UPSTREAMS_CONFIG` 或 `--upstreams-config` 指定 JSON 文件。
[配置示例](README.md#configure-upstreams) 同时演示了三种路由。

| 类型 | 配置与行为 |
| --- | --- |
| `mcp-http` | 配置 `url` 和可选的 `bearerTokenEnvVar` 或 `oauthProvider`。 |
| `mcp-stdio` | 运维人员指定 `command`、`args`、`cwd` 与 `env`。只继承 PATH 并合并显式环境变量。 |
| `rest` | 固定 `baseUrl` 和各工具的路径、方法、输入字段。GET 和 DELETE 传查询参数，其他支持的方法发送 JSON。 |
| 应用连接器 | 配置 `codexAppsFallback: true` 或在未配置该字段时设置 `MCP_GATEWAY_CODEX_APPS=1`，并准备已登录的 Codex CLI。 |

上游 OAuth 2.0 在 `oauthProviders` 中声明，支持 `client_credentials` 与
`refresh_token`。客户端访问网关的认证单独配置。非回环监听必须设置
`MCP_GATEWAY_TOKEN` 或 `--oauth-config`。密钥配置保存在仓库外，限制文件读取权限。
[部署示例](deploy) 包含服务单元、反向代理和适用于 MemoryBridge 身份域的可选配置脚本。

可接入 [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) 的记忆与设备控制、
[云端浏览器](https://github.com/Shermanxwz/cloud-browser-mcp)、
[Google Flow](https://github.com/Shermanxwz/google-flow-mcp) 与
[Google Cloud / Colab](https://github.com/Shermanxwz/google-ultra-mcp)，
再将统一入口连接至 [agent-web](https://github.com/Shermanxwz/agent-web)。
