// Optional direct adapters for the standalone gateway. Only operator configuration
// chooses a destination URL, command, arguments, working directory or environment.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const timeout = value => Number.isSafeInteger(value) && value > 0 && value <= 3600000 ? value : 30000;

export class RestUpstream {
  constructor(config, { fetchImpl = fetch, oauthProvider } = {}) {
    const base = new URL(config.baseUrl);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password) {
      throw new Error('Invalid REST base URL');
    }
    this.fetch = fetchImpl;
    this.config = config;
    this.oauth = oauthProvider;
    this.tools = new Map();
    for (const tool of config.tools ?? []) {
      const url = new URL(tool.path, base);
      const method = String(tool.method ?? 'GET').toUpperCase();
      if (!tool.path || url.origin !== base.origin || url.username || url.password ||
          !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
          !/^[\w.-]+$/.test(tool.name ?? '') || this.tools.has(tool.name)) {
        throw new Error('Invalid or duplicate REST mapping');
      }
      const inputSchema = tool.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false };
      const definition = { name: tool.name, description: tool.description ?? '', inputSchema,
        annotations: { readOnlyHint: method === 'GET' } };
      this.tools.set(tool.name, { url, method, definition });
    }
    if (!this.tools.size) throw new Error('REST requires at least one tool');
  }

  listTools() {
    return Array.from(this.tools.values(), row => row.definition);
  }

  async callTool(name, args = {}, { signal } = {}) {
    const spec = this.tools.get(name);
    if (!spec || !object(args)) throw new Error('Invalid REST call');
    const { method, definition: { inputSchema } } = spec;
    if (inputSchema.additionalProperties !== true && Object.keys(args).some(k => !Object.hasOwn(inputSchema.properties ?? {}, k))) {
      throw new Error('Unexpected REST argument');
    }
    if (inputSchema.required?.some(k => !Object.hasOwn(args, k))) throw new Error('Missing required REST argument');
    const url = new URL(spec.url);
    const headers = new Headers(this.config.headers);
    const tokenEnv = this.config.bearerTokenEnvVar;
    const token = this.oauth ? await this.oauth.getAccessToken() : tokenEnv ? process.env[tokenEnv] : null;
    if ((tokenEnv || this.oauth) && !token) throw new Error('REST credential unavailable');
    if (token) headers.set('Authorization', 'Bearer ' + token);
    const limit = AbortSignal.timeout(timeout(this.config.timeoutMs));
    const options = { method, headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit };
    if (method === 'GET' || method === 'DELETE') {
      for (const [key, value] of Object.entries(args)) {
        if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error('Expected scalar query values');
        url.searchParams.set(key, String(value));
      }
    } else {
      headers.set('Content-Type', 'application/json');
      options.body = JSON.stringify(args);
    }
    const response = await this.fetch(url, options);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`REST upstream returned HTTP ${response.status}`);
    }
    const text = await response.text();
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    return { content: [{ type: 'text', text }], structuredContent: object(value) ? value : { value } };
  }
}

export class StdioUpstream {
  constructor(config) {
    if (typeof config.command !== 'string' || !config.command ||
        (config.args != null && (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string')))) {
      throw new Error('Invalid stdio command or arguments');
    }
    this.config = config;
    this.pending = new Map();
    this.sequence = 0;
  }

  #disconnect(child, error) {
    if (child !== this.child) return;
    this.child = null;
    this.ready = null;
    for (const request of [...this.pending.values()]) request.finish(error);
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.stdin.end();
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }

  #send(message) {
    const child = this.child;
    if (!child?.stdin.writable) throw new Error('Local MCP unavailable');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #request(method, params, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = ++this.sequence;
      const finish = (error, value) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancelled);
        if (error) reject(error);
        else resolve(value);
      };
      const cancelled = () => {
        finish(signal?.reason ?? new Error('Local MCP timeout'));
        try { this.#send({ method: 'notifications/cancelled', params: { requestId: id } }); } catch {}
      };
      const timer = setTimeout(cancelled, timeout(this.config.timeoutMs));
      this.pending.set(id, { finish });
      signal?.addEventListener('abort', cancelled, { once: true });
      try { this.#send({ id, method, params }); } catch (error) { finish(error); }
    });
  }

  async #start() {
    const { command, args = [], env = {}, cwd } = this.config;
    const child = spawn(command, args, {
      cwd, env: { PATH: process.env.PATH, ...env }, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child = child;
    const failed = () => this.#disconnect(child, new Error('Local MCP process disconnected'));
    child.once('error', failed);
    child.once('exit', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (child !== this.child) return;
      let data;
      try { data = JSON.parse(line); } catch { return failed(); }
      if (data?.id == null) return;
      if (data.method) {
        try {
          this.#send(data.method === 'ping' ? { id: data.id, result: {} }
            : { id: data.id, error: { code: -32601, message: 'Unsupported method' } });
        } catch { failed(); }
        return;
      }
      this.pending.get(data.id)?.finish(data.error ? new Error(data.error.message || 'Local MCP error') : null, data.result);
    });
    try {
      const reply = await this.#request('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-gateway', version: '1.0.0' },
      });
      if (!reply?.protocolVersion) throw new Error('Invalid local MCP handshake');
      this.instructions = String(reply?.instructions ?? '');
      this.#send({ method: 'notifications/initialized', params: {} });
    } catch (error) {
      this.#disconnect(child, error);
      throw error;
    }
  }

  async listTools() {
    await (this.ready ??= this.#start());
    const tools = [], seen = new Set();
    let cursor;
    do {
      const page = await this.#request('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(page?.tools)) throw new Error('Invalid local MCP catalog');
      for (const tool of page.tools) tools.push(tool);
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor))) throw new Error('Invalid local MCP cursor');
      seen.add(cursor);
    } while (cursor);
    return tools;
  }

  async callTool(name, args = {}, { signal } = {}) {
    signal?.throwIfAborted();
    await (this.ready ??= this.#start());
    return this.#request('tools/call', { name, arguments: args }, signal);
  }

  async close() {
    const child = this.child;
    if (!child) return;
    const exited = once(child, 'close').catch(() => {});
    this.#disconnect(child, new Error('Local MCP closed'));
    await exited;
  }
}
