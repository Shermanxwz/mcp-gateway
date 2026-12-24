// Minimal zero-dependency JSON-RPC client for `codex app-server` (stdio or websocket)
import { spawn } from 'node:child_process';
import readline from 'node:readline';

export class CodexAppServerClient {
  constructor({
    codexBin = process.env.MCP_GATEWAY_CODEX_BIN || 'codex',
    cwd = process.cwd(),
    experimental = true,
  } = {}) {
    this.codexBin = codexBin;
    this.cwd = cwd;
    this.experimental = experimental;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.startPromise = null;
    this.ready = false;
  }

  async start() {
    if (this.ready && this.child && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      const args = ['app-server', '--listen', 'stdio://'];
      const child = spawn(this.codexBin, args, {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.child = child;
      this.rl = readline.createInterface({ input: child.stdout });
      this.rl.on('line', (line) => this.#onLine(line));
      child.stderr.on('data', () => {
        // Drain stderr silently so stdio MCP stdout stays clean
      });
      child.on('error', error => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(error);
        }
        this.pending.clear();
        this.ready = false;
        this.child = null;
      });
      child.stdin.on('error', () => {});
      child.once('exit', () => {
        this.ready = false;
        this.child = null;
        this.startPromise = null;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('codex app-server exited'));
        }
        this.pending.clear();
      });

      await this.#rawRequest('initialize', {
        clientInfo: { name: 'mcp-gateway', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }, 25_000);
      this.#rawNotify('initialized', {});
      this.ready = true;
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  #onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'Codex RPC error');
        err.code = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    // Auto-respond to server-initiated ping/requests if any
    if (msg && msg.id !== undefined && msg.method) {
      this.#send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }

  #send(payload) {
    if (!this.child?.stdin?.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #rawNotify(method, params = {}) {
    this.#send({ jsonrpc: '2.0', method, params });
  }

  #rawRequest(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timeout (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = 30_000) {
    await this.start();
    return this.#rawRequest(method, params, timeoutMs);
  }

  async close() {
    this.ready = false;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.child && !this.child.killed) {
      try {
        this.child.kill('SIGTERM');
      } catch {}
    }
    this.child = null;
  }
}
