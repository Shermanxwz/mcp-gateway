// Direct Upstream Manager for mcp-gateway (MCP Streamable HTTP + OAuth client_credentials/refresh_token + Spaceship API)
import fs from 'node:fs';
import { RestUpstream, StdioUpstream } from './portable-upstreams.mjs';
import { collectMcpPages } from './mcp-catalog.js';
import { createHash } from 'node:crypto';
import { SpaceshipApiUpstream } from './spaceship-upstream.mjs';

export { collectMcpPages };
export const DEFAULT_UPSTREAMS_CONFIG_PATH = '/etc/mcp-gateway/upstreams.json';
const TOOL_PAGE_SIZE = 300;

// Both hubs replace the entire catalog on refresh. Sort and hash once per
// snapshot so walking N tools doesn't rescan all N names for every page.
const orderedCatalogs = new WeakMap();
function orderedCatalog(catalog, scopeMode) {
  const cached = orderedCatalogs.get(catalog);
  if (cached && cached.scopeMode === scopeMode && cached.entries.length === catalog.tools.size) return cached;
  const entries = [...catalog.tools.values()];
  const rank = t => t.isDirectUpstream ? 0 : t.inPersonalScope ? 1 : 2;
  entries.sort((a, b) => {
    const priority = rank(a) - rank(b);
    if (priority) return priority;
    const left = a.definition.name;
    const right = b.definition.name;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([scopeMode, entries.map(t => t.definition.name)])).digest('base64url');
  const ordered = { entries, fingerprint, scopeMode };
  orderedCatalogs.set(catalog, ordered);
  return ordered;
}

// Prefer direct and personal routes on the first page for single-page clients.
export function advertisedToolPage(catalog, scopeMode, cursor) {
  if (!catalog) {
    if (cursor == null) return { entries: [] };
    throw Object.assign(new Error('Catalog unavailable. Restart from the first page.'), { rpcCode: -32602 });
  }
  if (cursor == null && catalog.tools.size <= TOOL_PAGE_SIZE) return { entries: [...catalog.tools.values()] };
  const { entries, fingerprint } = orderedCatalog(catalog, scopeMode);
  const token = offset => offset + '.' + fingerprint;
  let offset = 0;
  if (cursor != null) {
    offset = typeof cursor === 'string' ? Number(cursor.split('.', 1)[0]) : 0;
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= entries.length
        || offset % TOOL_PAGE_SIZE || cursor !== token(offset)) {
      throw Object.assign(new Error('Invalid or outdated tools/list cursor. Restart from the first page.'), { rpcCode: -32602 });
    }
  }
  const end = offset + TOOL_PAGE_SIZE;
  return { entries: entries.slice(offset, end), ...(end < entries.length ? { nextCursor: token(end) } : {}) };
}

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function isNodeTestRuntime() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT
    || process.execArgv.includes('--test')
    || /\.test\.m?js$/.test(process.argv[1] || ''),
  );
}

export function loadUpstreamsConfig({
  upstreamsConfig = null,
  upstreamsConfigPath = process.env.MCP_GATEWAY_UPSTREAMS_CONFIG || '',
  allowDefaultFile = !isNodeTestRuntime(),
} = {}) {
  let resolved = upstreamsConfig;
  if (resolved == null) {
    const explicitPath = String(upstreamsConfigPath || '').trim();
    if (explicitPath) {
      resolved = JSON.parse(fs.readFileSync(explicitPath, 'utf8'));
    } else if (allowDefaultFile && fs.existsSync(DEFAULT_UPSTREAMS_CONFIG_PATH)) {
      resolved = JSON.parse(fs.readFileSync(DEFAULT_UPSTREAMS_CONFIG_PATH, 'utf8'));
    } else {
      return null;
    }
  }
  if (!isObject(resolved) || !Array.isArray(resolved.upstreams)) {
    throw new Error('Upstreams configuration must be an object containing an "upstreams" array.');
  }
  return resolved;
}

export class OAuthClientCredentialsProvider {
  constructor({ tokenEndpoint, clientId, clientSecret, scopes = [], fetchImpl = fetch } = {}) {
    if (!tokenEndpoint || !clientId || !clientSecret) {
      throw new Error('OAuthClientCredentialsProvider requires tokenEndpoint, clientId, and clientSecret');
    }
    this.tokenEndpoint = tokenEndpoint;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.scopes = Array.isArray(scopes) ? scopes.filter(Boolean) : [];
    this.fetchImpl = fetchImpl;
    this._accessToken = '';
    this._expiresAtMs = 0;
    this._inFlight = null;
  }

  invalidate() {
    this._accessToken = '';
    this._expiresAtMs = 0;
  }

  async getAccessToken() {
    if (this._accessToken && Date.now() + 30_000 < this._expiresAtMs) {
      return this._accessToken;
    }
    if (this._inFlight) return this._inFlight;
    this._inFlight = (async () => {
      const form = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_secret: this.clientSecret,
      });
      if (this.scopes.length) {
        form.set('scope', this.scopes.join(' '));
      }
      const resp = await this.fetchImpl(this.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`OAuth token request failed (${resp.status}): ${body.slice(0, 200)}`);
      }
      const payload = await resp.json();
      if (!payload?.access_token) {
        throw new Error('OAuth token response missing access_token');
      }
      const expiresInSec = Math.max(60, Number(payload.expires_in) || 300);
      this._accessToken = payload.access_token;
      this._expiresAtMs = Date.now() + expiresInSec * 1000;
      return this._accessToken;
    })();
    try {
      return await this._inFlight;
    } finally {
      this._inFlight = null;
    }
  }
}

export class OAuthRefreshTokenProvider {
  constructor({
    tokenEndpoint = '',
    clientId = '',
    clientSecret = '',
    refreshToken = '',
    credentialsFile = '',
    fetchImpl = fetch,
  } = {}) {
    this.credentialsFile = String(credentialsFile || '').trim();
    this.tokenEndpoint = String(tokenEndpoint || '').trim();
    this.clientId = String(clientId || '').trim();
    this.clientSecret = String(clientSecret || '').trim();
    this.refreshToken = String(refreshToken || '').trim();
    this.fetchImpl = fetchImpl;
    this._accessToken = '';
    this._expiresAtMs = 0;
    this._inFlight = null;

    if (!this.credentialsFile && (!this.clientId || !this.refreshToken)) {
      throw new Error('OAuthRefreshTokenProvider requires credentialsFile or clientId and refreshToken');
    }
  }

  invalidate() {
    this._accessToken = '';
    this._expiresAtMs = 0;
  }

  #resolveCredentials() {
    let fileCfg = {};
    if (this.credentialsFile) {
      if (!fs.existsSync(this.credentialsFile)) {
        throw new Error(`OAuth credentialsFile not found: ${this.credentialsFile}`);
      }
      fileCfg = JSON.parse(fs.readFileSync(this.credentialsFile, 'utf8'));
    }
    const tokenEndpoint = this.tokenEndpoint || String(fileCfg.token_uri || '').trim() || 'https://oauth2.googleapis.com/token';
    const clientId = this.clientId || String(fileCfg.client_id || '').trim();
    const clientSecret = this.clientSecret || String(fileCfg.client_secret || '').trim();
    const refreshToken = this.refreshToken || String(fileCfg.refresh_token || '').trim();
    if (!clientId || !refreshToken) {
      throw new Error('OAuthRefreshTokenProvider missing client_id or refresh_token');
    }
    return { tokenEndpoint, clientId, clientSecret, refreshToken };
  }

  async getAccessToken() {
    if (this._accessToken && Date.now() + 60_000 < this._expiresAtMs) {
      return this._accessToken;
    }
    if (this._inFlight) return this._inFlight;
    this._inFlight = (async () => {
      const { tokenEndpoint, clientId, clientSecret, refreshToken } = this.#resolveCredentials();
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
      });
      if (clientSecret) {
        form.set('client_secret', clientSecret);
      }
      const resp = await this.fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`OAuth refresh_token request failed (${resp.status}): ${body.slice(0, 200)}`);
      }
      const payload = await resp.json();
      if (!payload?.access_token) {
        throw new Error('OAuth refresh_token response missing access_token');
      }
      const expiresInSec = Math.max(60, Number(payload.expires_in) || 300);
      this._accessToken = payload.access_token;
      this._expiresAtMs = Date.now() + expiresInSec * 1000;
      return this._accessToken;
    })();
    try {
      return await this._inFlight;
    } finally {
      this._inFlight = null;
    }
  }
}

function parseMcpHttpResponse(rawText, contentType = '') {
  if (String(contentType).toLowerCase().includes('text/event-stream')) {
    const messages = [];
    for (const block of rawText.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length) {
        try {
          messages.push(JSON.parse(dataLines.join('\n')));
        } catch {
          // Ignore comments/heartbeats
        }
      }
    }
    const rpcReply = [...messages].reverse().find((m) => isObject(m) && (m.result !== undefined || m.error !== undefined));
    return rpcReply || messages[messages.length - 1] || {};
  }
  return rawText.trim() ? JSON.parse(rawText) : {};
}

export class DirectMcpHttpClient {
  constructor({
    id,
    url,
    headers = {},
    bearerToken = '',
    oauthProvider = null,
    timeoutMs = 30_000,
    callTimeoutMs = 600_000,
    fetchImpl = fetch,
  } = {}) {
    if (!url) throw new Error(`Upstream ${id || '<unnamed>'} missing url`);
    this.id = id;
    this.url = url;
    this.staticHeaders = isObject(headers) ? { ...headers } : {};
    this.bearerToken = bearerToken;
    this.oauthProvider = oauthProvider;
    this.timeoutMs = timeoutMs;
    this.callTimeoutMs = callTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.sessionId = '';
    this.instructions = '';
    this.initialized = false;
    this._initPromise = null;
    this._nextId = 1;
  }

  async #buildHeaders(includeSession = true) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'mcp-gateway/1.1',
      ...this.staticHeaders,
    };
    if (this.oauthProvider) {
      const tok = await this.oauthProvider.getAccessToken();
      h.Authorization = `Bearer ${tok}`;
    } else if (this.bearerToken) {
      h.Authorization = `Bearer ${this.bearerToken}`;
    }
    if (includeSession && this.sessionId) {
      h['Mcp-Session-Id'] = this.sessionId;
    }
    return h;
  }

  async #postRpc(payload, { includeSession = true, timeoutMs = this.timeoutMs, signal = null } = {}) {
    const headers = await this.#buildHeaders(includeSession);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([timeoutSig, signal]) : (signal || timeoutSig);
    const resp = await this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    const sid = resp.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const rawText = await resp.text();
    if (!resp.ok) {
      const err = new Error(`Upstream ${this.id} HTTP ${resp.status}: ${rawText.slice(0, 300)}`);
      err.httpStatus = resp.status;
      err.rawBody = rawText;
      throw err;
    }
    const parsed = parseMcpHttpResponse(rawText, resp.headers.get('content-type') || '');
    if (parsed?.error) {
      const err = new Error(parsed.error.message || `Upstream ${this.id} RPC error`);
      err.rpcCode = parsed.error.code || -32000;
      throw err;
    }
    return parsed?.result ?? {};
  }

  async ensureInitialized({ force = false } = {}) {
    if (this.initialized && !force) return;
    if (this._initPromise && !force) return this._initPromise;
    this._initPromise = (async () => {
      this.sessionId = '';
      this.initialized = false;
      const doInit = () => this.#postRpc({
        jsonrpc: '2.0',
        id: this._nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'mcp-gateway', version: '1.1.0' },
        },
      }, { includeSession: false, timeoutMs: this.timeoutMs });

      let res;
      try {
        res = await doInit();
      } catch (err) {
        if (err.httpStatus === 401 && this.oauthProvider) {
          this.oauthProvider.invalidate();
          res = await doInit();
        } else {
          throw err;
        }
      }
      if (typeof res?.instructions === 'string' && res.instructions.trim()) {
        this.instructions = res.instructions.trim();
      }
      if (this.sessionId) {
        await this.#postRpc({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        }, { includeSession: true, timeoutMs: 8_000 }).catch(() => {});
      }
      this.initialized = true;
    })();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  async listTools({ forceReinit = false } = {}) {
    await this.ensureInitialized({ force: forceReinit });
    const fetchPages = () => collectMcpPages(params => this.#postRpc({
      jsonrpc: '2.0',
      id: this._nextId++,
      method: 'tools/list',
      params,
    }, { includeSession: true, timeoutMs: this.timeoutMs }), 'tools');

    try {
      return await fetchPages();
    } catch (err) {
      if (err.httpStatus === 401 && this.oauthProvider) {
        this.oauthProvider.invalidate();
        await this.ensureInitialized({ force: true });
        return fetchPages();
      }
      if (err.httpStatus === 400 || err.httpStatus === 404) {
        await this.ensureInitialized({ force: true });
        return fetchPages();
      }
      throw err;
    }
  }

  async callTool(toolName, args = {}, { signal = null } = {}) {
    await this.ensureInitialized();
    const invoke = () => this.#postRpc({
      jsonrpc: '2.0',
      id: this._nextId++,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }, { includeSession: true, timeoutMs: this.callTimeoutMs, signal });

    try {
      return await invoke();
    } catch (err) {
      if (signal?.aborted) throw err;
      // Only retry pre-execution HTTP auth expiry (401) or lost Streamable-HTTP session (404 Session not found).
      if (err.httpStatus === 401 && this.oauthProvider) {
        this.oauthProvider.invalidate();
        return invoke();
      }
      if (err.httpStatus === 404 && this.sessionId && /session/i.test(String(err.rawBody || err.message || ''))) {
        await this.ensureInitialized({ force: true });
        return invoke();
      }
      throw err;
    }
  }

  async close() {
    if (this.sessionId) {
      try {
        const headers = await this.#buildHeaders(true);
        await this.fetchImpl(this.url, {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(3_000),
        });
      } catch {
        // Best-effort session teardown
      }
      this.sessionId = '';
    }
    this.initialized = false;
  }
}

export class DirectUpstreamManager {
  constructor(config = null, { fetchImpl = fetch, cacheTtlMs = null } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    const configuredTtl = Number(cacheTtlMs ?? config?.cacheTtlMs);
    this.cacheTtlMs = Number.isFinite(configuredTtl) && configuredTtl >= 0 ? configuredTtl : 60_000;
    this.oauthProviders = new Map();
    this.entries = new Map();
    this._cachedSnapshot = null;
    this._cachedAt = 0;
    this._fetchInFlight = null;

    if (!isObject(config)) return;
    for (const [providerName, pCfg] of Object.entries(config.oauthProviders || {})) {
      if (!isObject(pCfg)) continue;
      const grantType = String(pCfg.grantType || 'client_credentials').trim();
      if (grantType === 'refresh_token' || grantType === 'google_adc') {
        this.oauthProviders.set(providerName, new OAuthRefreshTokenProvider({
          tokenEndpoint: pCfg.tokenEndpoint,
          clientId: pCfg.clientId,
          clientSecret: pCfg.clientSecret,
          refreshToken: pCfg.refreshToken,
          credentialsFile: pCfg.credentialsFile,
          fetchImpl,
        }));
      } else {
        this.oauthProviders.set(providerName, new OAuthClientCredentialsProvider({
          tokenEndpoint: pCfg.tokenEndpoint,
          clientId: pCfg.clientId,
          clientSecret: pCfg.clientSecret,
          scopes: pCfg.scopes,
          fetchImpl,
        }));
      }
    }

    for (const item of config.upstreams || []) {
      if (!isObject(item) || item.enabled === false || !item.id) continue;
      const id = String(item.id).trim();
      const type = String(item.type || 'mcp-http').trim();
      if (!id || this.entries.has(id) || ['mcp-gateway', 'codex_apps'].includes(id)) {
        throw new Error('Missing, duplicate or reserved upstream ID');
      }
      let driver;
      if (type === 'mcp-stdio') {
        driver = new StdioUpstream(item);
      } else if (type === 'rest') {
        const oauthProvider = item.oauthProvider ? this.oauthProviders.get(item.oauthProvider) : null;
        if (item.oauthProvider && !oauthProvider) throw new Error('Unknown REST OAuth provider');
        driver = new RestUpstream(item, { fetchImpl, oauthProvider });
      } else if (type === 'spaceship-api') {
        driver = new SpaceshipApiUpstream({
          baseUrl: item.baseUrl,
          apiKey: item.apiKey,
          apiSecret: item.apiSecret,
          contactsStorePath: item.contactsStorePath || '',
          fetchImpl,
        });
      } else if (type === 'mcp-http') {
        const oauthProvider = item.oauthProvider ? this.oauthProviders.get(item.oauthProvider) : null;
        if (item.oauthProvider && !oauthProvider) {
          throw new Error(`Upstream "${id}" references unknown oauthProvider "${item.oauthProvider}"`);
        }
        const bearerTokenEnvVar = String(item.bearerTokenEnvVar || '').trim();
        const bearerToken = String(
          item.bearerToken || (bearerTokenEnvVar ? process.env[bearerTokenEnvVar] : '') || '',
        ).trim();
        driver = new DirectMcpHttpClient({
          id,
          url: item.url,
          headers: item.headers,
          bearerToken,
          oauthProvider,
          timeoutMs: Number(item.timeoutMs) || 25_000,
          callTimeoutMs: Number(item.callTimeoutMs) || 600_000,
          fetchImpl,
        });
      } else {
        throw new Error(`Unsupported upstream type "${type}" for "${id}"`);
      }

      this.entries.set(id, {
        id,
        type,
        name: String(item.name || id).trim(),
        description: String(item.description || '').trim(),
        legacyAppId: String(item.legacyAppId || '').trim(),
        legacyAppIds: Array.isArray(item.legacyAppIds)
          ? item.legacyAppIds.map((x) => String(x || '').trim()).filter(Boolean)
          : [],
        legacyPrefix: String(item.legacyPrefix || id).trim(),
        isCustomMcp: item.isCustomMcp !== false,
        driver,
      });
    }
  }

  get hasUpstreams() {
    return this.entries.size > 0;
  }

  matchesConfiguredPrefix(toolName) {
    const raw = String(toolName || '').trim();
    if (!raw) return false;
    for (const entry of this.entries.values()) {
      for (const p of new Set([entry.id, entry.legacyPrefix].filter(Boolean))) {
        if (raw.startsWith(`${p}__`) || raw.startsWith(`${p}.`)) return true;
      }
    }
    return false;
  }

  get codexAppsFallback() {
    return this.config?.codexAppsFallback ?? (process.env.MCP_GATEWAY_CODEX_APPS === '1');
  }

  get annotationPolicy() {
    return String(this.config?.annotationPolicy || 'strict');
  }

  async fetchServers({ forceRefresh = false } = {}) {
    if (!this.entries.size) {
      return { servers: [], coveredAppIds: new Set(), errors: [] };
    }
    const now = Date.now();
    const effectiveTtlMs = this._cachedSnapshot?.errors?.length > 0
      ? Math.min(this.cacheTtlMs, 3_000)
      : this.cacheTtlMs;
    if (!forceRefresh && this._cachedSnapshot && effectiveTtlMs > 0 && (now - this._cachedAt) < effectiveTtlMs) {
      return this._cachedSnapshot;
    }
    if (!forceRefresh && this._fetchInFlight) {
      return this._fetchInFlight;
    }

    const runFetch = (async () => {
      const items = [...this.entries.values()];
      const settled = await Promise.allSettled(
        items.map(async (entry) => {
          const toolList = entry.type === 'spaceship-api'
            ? entry.driver.listTools()
            : await entry.driver.listTools({ forceReinit: forceRefresh });
          const toolsObj = {};
          for (const t of toolList) {
            if (isObject(t) && typeof t.name === 'string' && t.name) {
              toolsObj[t.name] = t;
            }
          }
          const desc = entry.description || entry.driver.instructions || '';
          return {
            name: entry.id,
            isDirectUpstream: true,
            subMcpId: entry.legacyAppId || `direct:${entry.id}`,
            subMcpName: entry.name,
            subMcpDescription: desc,
            legacyAppId: entry.legacyAppId,
            legacyAppIds: entry.legacyAppIds,
            legacyPrefix: entry.legacyPrefix,
            isCustomMcp: entry.isCustomMcp,
            tools: toolsObj,
          };
        }),
      );

      const servers = [];
      const coveredAppIds = new Set();
      const errors = [];
      settled.forEach((res, idx) => {
        const entry = items[idx];
        if (res.status === 'fulfilled') {
          servers.push(res.value);
          if (entry.legacyAppId) coveredAppIds.add(entry.legacyAppId);
          for (const extraId of entry.legacyAppIds || []) coveredAppIds.add(extraId);
        } else {
          errors.push({ id: entry.id, error: res.reason?.message || String(res.reason) });
        }
      });
      const snapshot = { servers, coveredAppIds, errors };
      this._cachedSnapshot = snapshot;
      this._cachedAt = Date.now();
      return snapshot;
    })();

    this._fetchInFlight = runFetch;
    try {
      return await runFetch;
    } finally {
      if (this._fetchInFlight === runFetch) this._fetchInFlight = null;
    }
  }

  async callTool(serverId, toolName, args = {}, options = {}) {
    const entry = this.entries.get(serverId);
    if (!entry) {
      throw Object.assign(new Error(`Unknown direct upstream "${serverId}"`), { rpcCode: -32602 });
    }
    return entry.driver.callTool(toolName, args, options);
  }

  async close() {
    this._cachedSnapshot = null;
    this._cachedAt = 0;
    this._fetchInFlight = null;
    await Promise.allSettled(
      [...this.entries.values()].map((e) => (typeof e.driver.close === 'function' ? e.driver.close() : Promise.resolve())),
    );
  }
}
