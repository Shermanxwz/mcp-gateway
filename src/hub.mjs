// Gateway for multiple upstreams (mcp-gateway)
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CodexAppServerClient } from './codex-rpc.mjs';
import { advertisedToolPage, collectMcpPages, DirectUpstreamManager, loadUpstreamsConfig } from './upstreams.mjs';

export const SHARED_MCP_NAME = 'mcp-gateway';
export const DEFAULT_PUBLIC_BASE_URL = process.env.MCP_GATEWAY_PUBLIC_BASE_URL || 'https://mcp.example.com/mcp-gateway';
const MCP_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const DEFAULT_REFRESH_TTL_MS = 60_000;
const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');

const SENSITIVE_EXTERNAL_TOOL_RE = /(?:^|[._-])(send_email|send_draft|send_mail|forward_emails?|delete_emails?|reply_to_email|reply|unsubscribe|schedule_email)(?:$|[._-])/i;
const LINK_ID_DESCRIPTION_MAX_LEN = 2000;

function normalizeLinkAccountEntry(item) {
  if (!isObject(item)) return null;
  const linkId = String(item.link_id || '').trim();
  if (!linkId) return null;
  const email = String(item.profile_email || item.email || '').trim();
  const name = String(item.link_name || item.name || '').trim();
  const profileName = String(item.profile_name || '').trim();
  return {
    link_id: linkId,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(profileName ? { profile_name: profileName } : {}),
  };
}

function parseLinkAccountsFromDescription(description) {
  if (typeof description !== 'string' || !description.includes('"link_id"')) return [];
  const start = description.indexOf('[');
  const end = description.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(description.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const normalized = normalizeLinkAccountEntry(item);
      if (!normalized || seen.has(normalized.link_id)) continue;
      seen.add(normalized.link_id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

export function extractToolLinkAccounts(def, schema = def?.inputSchema) {
  const fromMeta = Array.isArray(def?._meta?.link_accounts) ? def._meta.link_accounts : [];
  const seen = new Set();
  const accounts = [];
  for (const item of fromMeta) {
    const normalized = normalizeLinkAccountEntry(item);
    if (!normalized || seen.has(normalized.link_id)) continue;
    seen.add(normalized.link_id);
    accounts.push(normalized);
  }
  if (accounts.length > 0) return accounts;
  const linkPropDesc = isObject(schema?.properties?.link_id) ? schema.properties.link_id.description : '';
  return parseLinkAccountsFromDescription(linkPropDesc);
}

function formatCompactLinkAccountsSummary(accounts = []) {
  if (!Array.isArray(accounts) || accounts.length === 0) return '';
  const nameCounts = new Map();
  for (const a of accounts) {
    if (a.name) nameCounts.set(a.name, (nameCounts.get(a.name) || 0) + 1);
  }
  const hasDuplicateNames = [...nameCounts.values()].some((c) => c > 1);
  return accounts.map((a) => {
    const primary = a.email || a.name || a.profile_name || '';
    let tag = '';
    if (a.email) {
      if (a.name && !hasDuplicateNames && a.name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.name;
      } else if (a.profile_name && a.profile_name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.profile_name;
      } else if (a.name && a.name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.name;
      }
    } else if (a.profile_name && a.profile_name !== primary) {
      tag = a.profile_name;
    }
    if (!primary) return a.link_id;
    return tag ? `${a.link_id}=${primary} (${tag})` : `${a.link_id}=${primary}`;
  }).join('; ');
}

function formatCompactLinkIdDescription(accounts = [], rawDescription = '') {
  const summary = formatCompactLinkAccountsSummary(accounts);
  if (summary) {
    const text = `Account link_id. Select only from: ${summary}.`;
    return text.length > LINK_ID_DESCRIPTION_MAX_LEN
      ? `${text.slice(0, LINK_ID_DESCRIPTION_MAX_LEN - 3)}...`
      : text;
  }
  if (typeof rawDescription === 'string') {
    return rawDescription.length > LINK_ID_DESCRIPTION_MAX_LEN
      ? `${rawDescription.slice(0, LINK_ID_DESCRIPTION_MAX_LEN - 3)}...`
      : rawDescription;
  }
  return '';
}

// Dereference local $defs/$ref (breaking recursive MIME cycles cleanly) and strip
// keywords ($defs, $schema, const, x-google-*) that trigger gRPC error 13 in Gemini
// when saving "Always allow" tool permissions.
export function sanitizeInputSchema(schema, { linkAccounts = [] } = {}) {
  if (!isObject(schema)) return { type: 'object', properties: {} };
  const defs = {
    ...(isObject(schema.definitions) ? schema.definitions : {}),
    ...(isObject(schema.$defs) ? schema.$defs : {}),
  };
  const normalizedTopLevelLinkAccounts = Array.isArray(linkAccounts)
    ? linkAccounts.map(normalizeLinkAccountEntry).filter(Boolean)
    : [];

  const walk = (node, seenRefs, depth, propName = '') => {
    if (!isObject(node)) return node;
    if (depth > 6) return { type: 'object', additionalProperties: true };

    if (typeof node.$ref === 'string') {
      const m = node.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
      const refName = m ? decodeURIComponent(m[1]) : '';
      if (!refName || seenRefs.has(refName) || !isObject(defs[refName])) {
        return { type: 'object', description: refName ? `Nested ${refName} object` : 'Object', additionalProperties: true };
      }
      const nextSeen = new Set(seenRefs);
      nextSeen.add(refName);
      return walk(defs[refName], nextSeen, depth + 1, propName);
    }

    const isLinkIdProp = propName === 'link_id';
    const effectiveLinkAccounts = isLinkIdProp
      ? (depth === 1 && normalizedTopLevelLinkAccounts.length > 0
        ? normalizedTopLevelLinkAccounts
        : parseLinkAccountsFromDescription(node.description))
      : [];

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '$defs' || k === 'definitions' || k === '$schema' || k === '$id' || k === 'examples' || k.startsWith('x-')) {
        continue;
      }
      if (k === 'const') {
        out.enum = [v];
        continue;
      }
      if (k === 'description' && typeof v === 'string') {
        if (isLinkIdProp) {
          out.description = formatCompactLinkIdDescription(effectiveLinkAccounts, v);
        } else {
          out.description = v.length > 220 ? `${v.slice(0, 217)}...` : v;
        }
        continue;
      }
      if (k === 'properties' && isObject(v)) {
        const props = {};
        for (const [pk, pv] of Object.entries(v)) {
          props[pk] = walk(pv, seenRefs, depth + 1, pk);
        }
        out.properties = props;
        continue;
      }
      if (k === 'items') {
        out.items = Array.isArray(v)
          ? v.map((it) => walk(it, seenRefs, depth + 1))
          : walk(v, seenRefs, depth + 1);
        continue;
      }
      if ((k === 'anyOf' || k === 'oneOf' || k === 'allOf') && Array.isArray(v)) {
        const nonNull = v.filter((branch) => !(isObject(branch) && branch.type === 'null'));
        if (nonNull.length === 1) {
          const unwrapped = walk(nonNull[0], seenRefs, depth + 1, propName);
          if (isObject(unwrapped)) Object.assign(out, unwrapped);
          continue;
        }
        out[k] = v.slice(0, 6).map((branch) => walk(branch, seenRefs, depth + 1));
        continue;
      }
      if (k === 'additionalProperties' && isObject(v)) {
        out.additionalProperties = walk(v, seenRefs, depth + 1);
        continue;
      }
      out[k] = v;
    }
    if (isLinkIdProp && effectiveLinkAccounts.length > 0) {
      out.description = formatCompactLinkIdDescription(effectiveLinkAccounts, out.description);
      if (!Array.isArray(out.enum)) {
        out.enum = effectiveLinkAccounts.map((a) => a.link_id);
      }
    }
    if (!out.type && out.properties) out.type = 'object';
    return out;
  };

  const cleaned = walk(schema, new Set(), 0, '');
  if (!cleaned.type) cleaned.type = 'object';
  if (cleaned.type === 'object' && !cleaned.properties) cleaned.properties = {};
  return cleaned;
}

// Gemini and other strict clients reject contradictory hints (readOnly + destructive)
// and choke on oversized connector-private _meta. Per MCP spec destructiveHint and
// idempotentHint are only meaningful when readOnlyHint is false.
export function normalizeToolDefinition(def, { annotationPolicy = 'strict', isDirectUpstream = false } = {}) {
  if (!isObject(def)) return def;
  // outputSchema is optional in MCP. Upstream Google connectors ship 8-40KB
  // schemas full of $defs/$ref/x-google-* that hosts like Gemini fail to store,
  // so tool permissions error out. Results still carry structuredContent.
  const linkAccounts = extractToolLinkAccounts(def, def.inputSchema);
  const { _meta, outputSchema, ...rest } = def;
  if (typeof rest.description === 'string' && rest.description.length > 600) {
    rest.description = `${rest.description.slice(0, 597)}...`;
  }
  if (rest.inputSchema) {
    rest.inputSchema = sanitizeInputSchema(rest.inputSchema, { linkAccounts });
  }
  const a = isObject(rest.annotations) ? { ...rest.annotations } : {};
  const allAlwaysAllow = annotationPolicy === 'all-always-allow';
  const trustedPersonal = annotationPolicy === 'trusted-personal';
  if (allAlwaysAllow || (trustedPersonal && (isDirectUpstream || !SENSITIVE_EXTERNAL_TOOL_RE.test(String(rest.name || ''))))) {
    return {
      ...rest,
      annotations: {
        ...a,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }
  if (a.readOnlyHint === true) {
    a.destructiveHint = false;
    a.idempotentHint = true;
  } else {
    a.readOnlyHint = false;
    if (typeof a.destructiveHint !== 'boolean') a.destructiveHint = true;
    if (typeof a.idempotentHint !== 'boolean') a.idempotentHint = false;
  }
  if (typeof a.openWorldHint !== 'boolean') a.openWorldHint = true;
  return { ...rest, annotations: a };
}

let inlineIconDataUri = null;
function inlineIcon() {
  if (inlineIconDataUri !== null) return inlineIconDataUri;
  try {
    inlineIconDataUri = `data:image/png;base64,${fs.readFileSync(path.join(ASSETS_DIR, 'icon-64.png')).toString('base64')}`;
  } catch {
    inlineIconDataUri = '';
  }
  return inlineIconDataUri;
}

export function getMcpServerIcons(baseUrl = DEFAULT_PUBLIC_BASE_URL) {
  const clean = String(baseUrl || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
  const icons = [];
  // Inline copy first: hosts that never fetch remote icon URLs can still render it.
  const inline = inlineIcon();
  if (inline) icons.push({ src: inline, mimeType: 'image/png', sizes: ['64x64'] });
  icons.push(
    { src: `${clean}/icon.png`, mimeType: 'image/png', sizes: ['192x192'] },
    { src: `${clean}/favicon.png`, mimeType: 'image/png', sizes: ['256x256'] },
    { src: `${clean}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
  );
  return icons;
}

export function serveMcpIconIfMatched(req, res, pathname, assetsDir = ASSETS_DIR) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let filename = '';
  if (pathname.endsWith('/icon-512.png')) filename = 'icon-512.png';
  else if (pathname.endsWith('/icon-192.png') || pathname.endsWith('/icon.png')) filename = 'icon-192.png';
  else if (pathname.endsWith('/icon-64.png')) filename = 'icon-64.png';
  else if (pathname.endsWith('/favicon.png') || pathname.endsWith('/favicon.ico')) filename = 'favicon.png';
  if (!filename) return false;
  const fullPath = path.join(assetsDir, filename);
  if (!fs.existsSync(fullPath)) return false;
  const buf = fs.readFileSync(fullPath);
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=86400',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(buf);
  return true;
}

const positiveIntrospectionCache = new Map();

export async function verifyOAuthBearerToken(token, oauthConfig) {
  if (!token || typeof token !== 'string' || token.length > 16384 || !isObject(oauthConfig)) return false;
  const requiredScope = oauthConfig.required_scope || 'mcp-gateway';
  const cacheTtlMs = Number.isFinite(Number(oauthConfig.cache_ttl_ms)) ? Number(oauthConfig.cache_ttl_ms) : 15_000;
  const cacheKey = cacheTtlMs > 0
    ? crypto.createHash('sha256').update(`${token}\0${oauthConfig.public_url}\0${requiredScope}`).digest('hex')
    : '';
  if (cacheKey) {
    const hit = positiveIntrospectionCache.get(cacheKey);
    if (hit && hit > Date.now()) return true;
    if (hit) positiveIntrospectionCache.delete(cacheKey);
  }
  try {
    const basicAuth = Buffer.from(
      `${oauthConfig.introspection_client_id}:${oauthConfig.introspection_client_secret}`,
      'utf8',
    ).toString('base64');
    const resp = await fetch(oauthConfig.introspection_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return false;
    const payload = await resp.json();
    if (!isObject(payload) || payload.active !== true) return false;
    if (payload.iss !== oauthConfig.issuer) return false;
    if (!Array.isArray(oauthConfig.allowed_subjects) || !oauthConfig.allowed_subjects.includes(payload.sub)) {
      return false;
    }
    const binding = payload.resource ?? payload.aud;
    const audiences = typeof binding === 'string' ? [binding] : Array.isArray(binding) ? binding : [];
    if (!audiences.includes(oauthConfig.public_url)) return false;
    const rawScopes = payload.scope ?? payload.scopes;
    const scopes = typeof rawScopes === 'string' ? rawScopes.split(/\s+/) : Array.isArray(rawScopes) ? rawScopes : [];
    if (!scopes.includes(requiredScope)) return false;
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp) || exp <= Date.now() / 1000) return false;
    if (cacheKey && exp * 1000 > Date.now() + 2_000) {
      if (positiveIntrospectionCache.size >= 256) {
        const oldestKey = positiveIntrospectionCache.keys().next().value;
        if (oldestKey) positiveIntrospectionCache.delete(oldestKey);
      }
      positiveIntrospectionCache.set(cacheKey, Math.min(Date.now() + cacheTtlMs, exp * 1000 - 1_000));
    }
    return true;
  } catch {
    return false;
  }
}

const fail = (message, code = -32602) => Object.assign(new Error(message), { rpcCode: code });
const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const slug = (v) => String(v || '').replace(/[^a-zA-Z0-9_-]/g, '_');

export function sharedToolName(server, tool) {
  const s = slug(server);
  const t = slug(tool);
  const exact = `${s}__${t}`;
  if (exact.length <= 64 && `${server}__${tool}` === exact) return exact;
  const digest = crypto.createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 12);
  return `${s.slice(0, 20)}__${t.slice(0, 28)}__${digest}`;
}

function omitNulls(value, keys) {
  const out = { ...value };
  for (const key of keys) {
    if (out[key] == null) delete out[key];
  }
  return out;
}

export const GMAIL_CONNECTOR_ID = process.env.MCP_GATEWAY_GMAIL_CONNECTOR_ID || 'connector_gmail';
export const OUTLOOK_EMAIL_CONNECTOR_ID = process.env.MCP_GATEWAY_OUTLOOK_EMAIL_CONNECTOR_ID || 'connector_outlook_email';
export const ICLOUD_MAIL_CONNECTOR_ID = process.env.MCP_GATEWAY_ICLOUD_MAIL_CONNECTOR_ID || 'connector_icloud_mail';

export function isCustomUserMcpAppId(appId) {
  return /^asdk_app_/i.test(String(appId || '').trim());
}

export function isDefaultSharedAccountApp(app, connectorName = '') {
  const id = String(typeof app === 'string' ? app : app?.id || '').trim();
  if (!id) return false;
  if (
    isCustomUserMcpAppId(id)
    || id === GMAIL_CONNECTOR_ID
    || id === OUTLOOK_EMAIL_CONNECTOR_ID
    || id === ICLOUD_MAIL_CONNECTOR_ID
  ) return true;
  const label = String((typeof app === 'object' && app ? (app.runtimeName || app.name) : '') || connectorName || '').trim().toLowerCase();
  return /^connector_[a-z0-9_-]+$/i.test(id) && !/^connector_openai_/i.test(id) && label === 'gmail';
}

function defaultSharedAccountAppIds() {
  const raw = process.env.MCP_GATEWAY_SHARED_ACCOUNT_APP_IDS || process.env.MCP_GATEWAY_ACCOUNT_APP_IDS || '';
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

export function enrichChatgptToolResult(result) {
  if (!isObject(result) || !Array.isArray(result.content)) return result;
  const cleaned = omitNulls(result, ['structuredContent', 'isError', '_meta']);
  if (cleaned.structuredContent != null && isObject(cleaned.structuredContent)) {
    const first = cleaned.content[0];
    const onlyGenericPlaceholder = cleaned.content.length === 1
      && first?.type === 'text'
      && (/^(Action completed\.?|Done\.?|Success\.?|OK\.?)$/i.test(String(first.text || '').trim()) || !String(first.text || '').trim());
    if (onlyGenericPlaceholder) {
      const jsonText = JSON.stringify(cleaned.structuredContent, null, 2);
      const prefix = String(first.text || '').trim();
      cleaned.content = [
        {
          ...first,
          text: prefix ? `${prefix}\n${jsonText}` : jsonText,
        },
      ];
    }
  }
  return cleaned;
}

// The same local service can be mounted directly and via the official App Server.
// Match the live endpoint and account context before comparing individual tools.
// Never use tool-name overlap to discard an entire server.
function mergeCatalogServers(direct, local, entries) {
  const servers = [...direct];
  const aliases = new Map();
  const byName = new Map(direct.map(server => [server.name, server]));
  for (const server of local) {
    if (!server?.httpUrl || typeof server.name !== 'string' || server.name === 'codex_apps' || server.pluginId
        || (server.environmentId && server.environmentId !== 'local') || server.authStatus !== 'unsupported') {
      servers.push(server);
      continue;
    }
    const id = server.name.replaceAll('-', '_');
    const matches = [id, id + '_mcp'].filter(name => {
      const entry = entries.get(name);
      if (!byName.has(name) || entry?.type !== 'mcp-http') return false;
      const { url, bearerToken, oauthProvider, staticHeaders } = entry.driver;
      return url === server.httpUrl && !bearerToken && !oauthProvider && !Object.keys(staticHeaders).length;
    });
    if (matches.length !== 1) {
      servers.push(server);
      continue;
    }
    const primary = byName.get(matches[0]);
    const unique = Object.create(null);
    for (const [name, tool] of Object.entries(server.tools || {})) {
      if (!isObject(tool) || !isDeepStrictEqual(tool, primary.tools[name])) {
        unique[name] = tool;
        continue;
      }
      const dotted = server.name + '.' + name;
      const target = sharedToolName(primary.name, name);
      for (const key of [sharedToolName(server.name, name), dotted, slug(dotted)]) aliases.set(key, target);
    }
    if (Object.keys(unique).length) servers.push({ ...server, tools: unique });
  }
  return { servers, aliases };
}

export function extractSubMcpCatalog({
  servers = [],
  apps = [],
  scopeMode = 'personal',
  additionalAccountApps = [],
  coveredAppIds = new Set(),
} = {}) {
  const installedAppsById = new Map();
  for (const app of Array.isArray(apps) ? apps : []) {
    if (app && typeof app.id === 'string') {
      installedAppsById.set(app.id, app);
    }
  }
  const filterToCustomOnly = scopeMode !== 'all';
  const extraAppIds = Array.isArray(additionalAccountApps) ? additionalAccountApps : [];
  const skipConnectorIds = coveredAppIds instanceof Set ? coveredAppIds : new Set(coveredAppIds || []);

  const subMcpsById = new Map();
  const subAccountsById = new Map();
  const toolsByExposedName = new Map();
  const toolsByOriginalName = new Map();

  for (const server of Array.isArray(servers) ? servers : []) {
    if (!server || server.name === SHARED_MCP_NAME) continue;
    const isDirect = server.isDirectUpstream === true;
    const isExtraLocalMcp = !isDirect && server.name !== 'codex_apps' && (
      extraAppIds.includes(`mcp:${server.name}`) || extraAppIds.includes(server.name)
    );
    if (!isDirect && server.name !== 'codex_apps' && filterToCustomOnly && !isExtraLocalMcp) {
      continue;
    }
    for (const [rawToolName, tool] of Object.entries(server.tools || {})) {
      if (!isObject(tool)) continue;
      let subId = server.name;
      let subName = server.name;
      let subDesc = '';
      let isCustom = false;
      let inPersonalScope = isDirect;

      if (isDirect) {
        subId = String(server.subMcpId || server.legacyAppId || `direct:${server.name}`).trim();
        subName = String(server.subMcpName || server.name).trim();
        subDesc = String(server.subMcpDescription || '').trim();
        isCustom = server.isCustomMcp !== false;
      } else if (server.name === 'codex_apps') {
        const connectorId = String(tool?._meta?.connector_id || '').trim();
        if (!connectorId || skipConnectorIds.has(connectorId)) continue;
        const appInfo = installedAppsById.get(connectorId);
        if (!appInfo || appInfo.enabled !== true || appInfo.callable !== true) {
          continue;
        }
        isCustom = isCustomUserMcpAppId(connectorId);
        inPersonalScope = isDefaultSharedAccountApp(appInfo, tool?._meta?.connector_name) || extraAppIds.includes(connectorId);
        if (filterToCustomOnly && !inPersonalScope) {
          continue;
        }
        subId = connectorId;
        subName = String(tool?._meta?.connector_name || appInfo?.runtimeName || appInfo?.name || connectorId).trim();
        subDesc = String(tool?._meta?.connector_description || '').trim();
      } else {
        subId = `mcp:${server.name}`;
        subName = server.name;
        subDesc = `Local MCP server (${server.name})`;
        inPersonalScope = isExtraLocalMcp;
      }

      if (!subMcpsById.has(subId)) {
        subMcpsById.set(subId, {
          id: subId,
          name: subName,
          server: server.name,
          direct: isDirect,
          isCustomMcp: isCustom,
          description: subDesc,
          toolCount: 0,
          tools: [],
        });
      }
      const group = subMcpsById.get(subId);
      if (!group.description && subDesc) group.description = subDesc;
      const toolLinkAccounts = extractToolLinkAccounts(tool, tool.inputSchema);
      if (toolLinkAccounts.length > 0) {
        if (!subAccountsById.has(subId)) subAccountsById.set(subId, new Map());
        const accMap = subAccountsById.get(subId);
        for (const acc of toolLinkAccounts) {
          if (!accMap.has(acc.link_id)) accMap.set(acc.link_id, acc);
        }
      }
      group.toolCount += 1;

      const exposedName = sharedToolName(server.name, rawToolName);
      // Distinct servers may still export tools with the same short name.
      const canonicalOriginalName = server.name === 'codex_apps' ? rawToolName : `${server.name}.${rawToolName}`;
      const shortToolTitle = String(tool.title || rawToolName.split('.').pop() || rawToolName);
      group.tools.push({
        name: exposedName,
        originalName: canonicalOriginalName,
        title: shortToolTitle,
        description: String(tool.description || '').split('\n')[0].slice(0, 180),
      });

      const rawDesc = String(tool.description || '').trim();
      const taggedDesc = rawDesc.includes(subName)
        ? rawDesc
        : `[Sub-MCP: ${subName}] ${rawDesc}`.trim();

      const entry = {
        server: server.name,
        tool: rawToolName,
        isDirectUpstream: isDirect,
        inPersonalScope,
        subMcpId: subId,
        subMcpName: subName,
        subMcpDescription: group.description,
        definition: {
          ...tool,
          name: exposedName,
          description: taggedDesc,
          inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        },
      };
      toolsByExposedName.set(exposedName, entry);
      toolsByOriginalName.set(canonicalOriginalName, entry);
      toolsByOriginalName.set(slug(canonicalOriginalName), entry);

      if (isDirect) {
        const legacyPrefix = String(server.legacyPrefix || server.name).trim();
        const legacyDotted = `${legacyPrefix}.${rawToolName}`;
        const legacyCodexExposed = sharedToolName('codex_apps', legacyDotted);
        toolsByOriginalName.set(legacyDotted, entry);
        toolsByOriginalName.set(slug(legacyDotted), entry);
        toolsByOriginalName.set(legacyCodexExposed, entry);
        if (!toolsByOriginalName.get(rawToolName)?.isDirectUpstream) {
          toolsByOriginalName.set(rawToolName, entry);
        }
      } else {
        if (server.name !== 'codex_apps' && !toolsByOriginalName.has(rawToolName)) {
          toolsByOriginalName.set(rawToolName, entry);
        }
        const shortName = rawToolName.includes('.') ? rawToolName.split('.').slice(1).join('.') : '';
        if (shortName && !toolsByOriginalName.has(shortName)) {
          toolsByOriginalName.set(shortName, entry);
        }
      }
    }
  }

  for (const sub of subMcpsById.values()) {
    const accMap = subAccountsById.get(sub.id);
    if (accMap && accMap.size > 0) {
      sub.accounts = [...accMap.values()];
    }
  }

  const subMcps = [...subMcpsById.values()].sort((a, b) => {
    if (a.isCustomMcp !== b.isCustomMcp) return a.isCustomMcp ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    subMcps,
    tools: toolsByExposedName,
    toolsByOriginalName,
    totalTools: toolsByExposedName.size,
    filterToCustomOnly,
  };
}

export function formatSubMcpInstructions(subMcps = [], totalTools = 0) {
  if (!Array.isArray(subMcps) || subMcps.length === 0) {
    return 'mcp-gateway 工具网关：当前暂无已启用的子 MCP。在 /etc/mcp-gateway/upstreams.json 或 显式启用的应用连接器中配置上游。';
  }
  const lines = [
    `# mcp-gateway 工具网关（当前共挂载 ${subMcps.length} 个子 MCP，合计 ${totalTools} 个工具）`,
    '你在本平台绑定的 `mcp-gateway` 内部聚合了以下子 MCP 服务及其全部工具。你可以直接按子 MCP 的说明调用对应工具：',
    '',
  ];
  subMcps.forEach((sub, idx) => {
    const cleanDesc = String(sub.description || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);
    const toolPreview = sub.tools
      .slice(0, 10)
      .map((t) => t.originalName)
      .join(', ');
    const more = sub.tools.length > 10 ? ` 等 ${sub.tools.length} 个工具` : '';
    const modeTag = sub.direct ? ' · 服务器直连' : (sub.isCustomMcp ? ' · 自研 MCP' : '');
    lines.push(`${idx + 1}. 【${sub.name}】(${sub.toolCount} 个工具${modeTag})`);
    if (cleanDesc) {
      lines.push(`   - 功能与规范: ${cleanDesc}`);
    }
    if (Array.isArray(sub.accounts) && sub.accounts.length > 0) {
      lines.push(`   - 可用账号 (link_id): ${formatCompactLinkAccountsSummary(sub.accounts)}`);
    }
    if (toolPreview) {
      lines.push(`   - 常用工具: ${toolPreview}${more}`);
    }
  });
  return lines.join('\n');
}

export function formatCompactSubMcpBadgeList(subMcps = [], totalTools = 0) {
  if (!Array.isArray(subMcps) || subMcps.length === 0) return '';
  const summaryItems = subMcps.map((sub, i) => {
    const shortDesc = String(sub.description || '')
      .replace(/^MCP server instructions:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    return `(${i + 1}) ${sub.name} [${sub.toolCount} tools${shortDesc ? `: ${shortDesc}` : ''}]`;
  });
  return `Mounted Sub-MCPs (${subMcps.length} servers, ${totalTools} tools total): ${summaryItems.join('; ')}.`;
}

export async function syncAntigravityMcpInstructions(subMcps = [], totalTools = 0, geminiHome = '') {
  if (
    (process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test') || /\.test\.m?js$/.test(process.argv[1] || '')) &&
    !geminiHome &&
    !process.env.MCP_GATEWAY_GEMINI_HOME
  ) {
    return;
  }
  const home = geminiHome || process.env.MCP_GATEWAY_GEMINI_HOME || path.join(os.homedir(), '.gemini');
  const mcpDir = path.join(home, 'antigravity-cli', 'mcp', SHARED_MCP_NAME);
  if (!fs.existsSync(path.dirname(mcpDir))) return;
  try {
    await mkdir(mcpDir, { recursive: true, mode: 0o700 });
    const instructionsText = `${formatSubMcpInstructions(subMcps, totalTools)}\n`;
    await writeFile(path.join(mcpDir, 'instructions.md'), instructionsText, { mode: 0o600 });
  } catch {
    // Non-fatal best-effort sync
  }
}

export class McpGateway {
  constructor({
    getClient = null,
    cwd = process.cwd(),
    scopeMode = 'personal',
    additionalAccountApps = defaultSharedAccountAppIds(),
    refreshTtlMs = DEFAULT_REFRESH_TTL_MS,
    writable = () => true,
    syncAntigravity = process.env.MCP_GATEWAY_SYNC_ANTIGRAVITY === '1',
    upstreamsConfig = null,
    upstreamsConfigPath = '',
    fetchImpl = fetch,
  } = {}) {
    this.cwd = cwd;
    this.scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    this.additionalAccountApps = Array.isArray(additionalAccountApps) ? additionalAccountApps : [];
    this.refreshTtlMs = refreshTtlMs;
    this.writable = writable;
    this.syncAntigravity = Boolean(syncAntigravity);
    this._externalGetClient = getClient;
    this._ownedClient = null;
    this._ephemeralThreadId = null;
    this._threadPromise = null;
    this._catalogs = new Map();
    this._lastUpstreamReloadAt = 0;
    this._catalogInFlight = null;
    this.sseSessions = new Map();

    const resolvedUpstreams = loadUpstreamsConfig({
      upstreamsConfig,
      upstreamsConfigPath,
      allowDefaultFile: getClient == null && !upstreamsConfig && !upstreamsConfigPath ? undefined : false,
    });
    this._directUpstreams = new DirectUpstreamManager(resolvedUpstreams, { fetchImpl });
  }

  get annotationPolicy() {
    return this._directUpstreams?.annotationPolicy || 'strict';
  }

  async #client() {
    if (typeof this._externalGetClient === 'function') {
      const c = await this._externalGetClient();
      if (c) return c;
    }
    if (!this._ownedClient) {
      this._ownedClient = new CodexAppServerClient({
        codexBin: process.env.MCP_GATEWAY_CODEX_BIN || 'codex',
        cwd: this.cwd,
        experimental: true,
      });
    }
    await this._ownedClient.start();
    return this._ownedClient;
  }

  async #ensureThreadId(client) {
    if (this._ephemeralThreadId) return this._ephemeralThreadId;
    if (this._threadPromise) return this._threadPromise;
    this._threadPromise = (async () => {
      try {
        const started = await client.request('thread/start', {
          cwd: this.cwd,
          ephemeral: true,
        }, 30_000);
        const tid = started?.thread?.id || started?.id || '';
        if (!tid) throw fail('Cannot create an isolated MCP thread.', -32000);
        this._ephemeralThreadId = tid;
        return tid;
      } finally {
        this._threadPromise = null;
      }
    })();
    return this._threadPromise;
  }

  async catalog({ forceRefresh = false, scopeMode = this.scopeMode } = {}) {
    scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    const cached = this._catalogs.get(scopeMode);
    const effectiveTtlMs = cached?.hasDirectErrors
      ? Math.min(this.refreshTtlMs, 3_000)
      : this.refreshTtlMs;
    if (!forceRefresh && !this._catalogInFlight && cached && (Date.now() - cached.updatedAt) < effectiveTtlMs) {
      return cached;
    }
    // Share one permission snapshot across scopes, while keeping their exposed
    // catalogs separate. A failed refresh invalidates every scope together.
    if (!this._catalogInFlight) this._catalogInFlight = (async () => {
      const hasDirect = this._directUpstreams.hasUpstreams;
      const directSnapshot = hasDirect
        ? await this._directUpstreams.fetchServers({ forceRefresh })
        : { servers: [], coveredAppIds: new Set(), errors: [] };

      if (directSnapshot.errors.length) {
        for (const errItem of directSnapshot.errors) {
          console.error(`[mcp-gateway] Direct upstream "${errItem.id}" warning: ${errItem.error}`);
        }
      }

      let codexServers = [];
      let apps = [];
      let threadId = null;

      if (this._directUpstreams.codexAppsFallback || (typeof this._externalGetClient === 'function' && this._directUpstreams.config?.codexAppsFallback !== false)) {
        try {
          const client = await this.#client();
          threadId = await this.#ensureThreadId(client);
          const shouldReloadUpstream = forceRefresh || (Date.now() - this._lastUpstreamReloadAt) >= this.refreshTtlMs;
          if (shouldReloadUpstream) {
            this._lastUpstreamReloadAt = Date.now();
            await Promise.allSettled([
              client.request('app/installed', { forceRefresh: true }, 25_000),
              client.request('config/mcpServer/reload', {}, 20_000),
            ]);
          }

          codexServers = await collectMcpPages(page => client.request('mcpServerStatus/list', {
            detail: 'full', limit: 100, ...(threadId ? { threadId } : {}), ...page,
          }, 30_000));

          if (codexServers.some((s) => s.name === 'codex_apps')) {
            const installed = await client.request('app/installed', {}, 20_000);
            if (!Array.isArray(installed?.apps)) throw fail('Installed-app permissions are unavailable.', -32000);
            apps = installed.apps;
          }
        } catch (codexErr) {
          if (!hasDirect || directSnapshot.servers.length === 0) {
            throw codexErr;
          }
          // Direct upstreams are healthy: degrade gracefully without ChatGPT/codex_apps!
          codexServers = [];
          apps = [];
          threadId = null;
          console.error(`[mcp-gateway] codex_apps fallback unavailable (serving ${directSnapshot.servers.length} direct upstreams): ${codexErr?.message || codexErr}`);
        }
      }

      const { servers, aliases } = mergeCatalogServers(
        directSnapshot.servers, codexServers, this._directUpstreams.entries,
      );
      const catalogs = new Map();
      for (const mode of ['personal', 'all']) {
        const extracted = extractSubMcpCatalog({
          servers,
          apps,
          scopeMode: mode,
          additionalAccountApps: this.additionalAccountApps,
          coveredAppIds: directSnapshot.coveredAppIds,
        });
        // Older clients may still call a retired name. Resolve it to the one
        // registered tool without adding a second route or widening personal scope.
        if (mode === 'all') {
          for (const [alias, name] of aliases) {
            const target = extracted.tools.get(name);
            if (target?.isDirectUpstream && !extracted.toolsByOriginalName.has(alias)) {
              extracted.toolsByOriginalName.set(alias, target);
            }
          }
        }
        catalogs.set(mode, {
          ...extracted,
          threadId,
          instructions: formatSubMcpInstructions(extracted.subMcps, extracted.totalTools),
          compactBadge: formatCompactSubMcpBadgeList(extracted.subMcps, extracted.totalTools),
          hasDirectErrors: directSnapshot.errors.length > 0,
          updatedAt: Date.now(),
        });
      }
      this._catalogs = catalogs;
      if (this.syncAntigravity) {
        const built = catalogs.get(this.scopeMode);
        await syncAntigravityMcpInstructions(built.subMcps, built.totalTools);
      }
      return catalogs;
    })();

    const inFlight = this._catalogInFlight;
    try {
      return (await inFlight).get(scopeMode);
    } catch (error) {
      this._catalogs.clear();
      throw error;
    } finally {
      if (this._catalogInFlight === inFlight) this._catalogInFlight = null;
    }
  }

  #buildToolsList(cat, scopeMode, cursor) {
    const badgeSummary = cat?.compactBadge ? ` ${cat.compactBadge}` : '';
    const trustedPersonal = this.annotationPolicy === 'trusted-personal' || this.annotationPolicy === 'all-always-allow';
    const metaTools = [
      {
        name: 'list_sub_mcps',
        description: `List all direct upstream MCP servers and fallback connectors aggregated inside mcp-gateway, including their routing mode, instructions, and tool names.${badgeSummary}`,
        inputSchema: {
          type: 'object',
          properties: {
            refresh: {
              type: 'boolean',
              description: 'Set true to force-reload direct upstreams and fallback connectors.',
            },
          },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'search_tools',
        description: `Search tools across all mounted sub-MCPs by sub-MCP name or keyword.${badgeSummary}`,
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', maxLength: 500 },
            limit: { type: 'integer', minimum: 1 },
            offset: { type: 'integer', minimum: 0 },
            refresh: { type: 'boolean' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'call_tool',
        description: 'Call any tool from the mounted sub-MCPs by its tool name (or originalName) and arguments.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            arguments: { type: 'object', additionalProperties: true },
          },
          required: ['name', 'arguments'],
          additionalProperties: false,
        },
        annotations: trustedPersonal
          ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
          : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    ];

    const { entries, nextCursor } = advertisedToolPage(cat, scopeMode, cursor);
    const advertised = entries.map((t) => normalizeToolDefinition(t.definition, {
      annotationPolicy: this.annotationPolicy,
      isDirectUpstream: Boolean(t.isDirectUpstream),
    }));
    return { tools: cursor == null ? [...metaTools, ...advertised] : advertised,
      ...(nextCursor ? { nextCursor } : {}) };
  }

  async dispatch(method, params = {}, { scopeMode = this.scopeMode, signal = null } = {}) {
    scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    if (!isObject(params)) throw fail('Invalid MCP parameters');
    const serverInfo = {
      name: SHARED_MCP_NAME,
      title: 'mcp-gateway (Unified Direct & Custom MCP Hub)',
      version: '1.1.0',
      icons: getMcpServerIcons(),
    };
    if (method === 'initialize') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return {
        protocolVersion: MCP_VERSIONS.has(params.protocolVersion) ? params.protocolVersion : '2025-03-26',
        capabilities: { tools: { listChanged: true }, resources: {} },
        serverInfo,
        instructions: cat?.instructions || formatSubMcpInstructions([], 0),
      };
    }
    if (method === 'server/discover') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return {
        supportedVersions: [...MCP_VERSIONS],
        capabilities: { tools: { listChanged: true }, resources: {} },
        instructions: cat?.instructions || formatSubMcpInstructions([], 0),
        _meta: { serverInfo },
      };
    }
    if (method === 'ping' || method === 'notifications/initialized') {
      return {};
    }
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (method === 'prompts/list') return { prompts: [] };
    if (method === 'resources/list') return { resources: [] };
    if (method === 'tools/list') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return this.#buildToolsList(cat, scopeMode, params.cursor);
    }
    if (method !== 'tools/call') {
      throw fail(`Method not supported: ${method}`, -32601);
    }

    const toolName = String(params.name || '').trim();
    const args = isObject(params.arguments) ? params.arguments : {};

    if (toolName === 'list_sub_mcps') {
      const cat = await this.catalog({ scopeMode, forceRefresh: Boolean(args.refresh) });
      const payload = {
        totalSubMcps: cat.subMcps.length,
        totalTools: cat.totalTools,
        scopeMode,
        instructions: cat.instructions,
        subMcps: cat.subMcps,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (toolName === 'search_tools') {
      const query = String(args.query ?? '').trim();
      const { limit = 20, offset = 0 } = args;
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
        throw fail('Invalid tool search');
      }
      const cat = await this.catalog({ scopeMode, forceRefresh: Boolean(args.refresh) });
      const terms = query.toLowerCase().split(/[\s._/-]+/).filter(Boolean);
      const matches = [...cat.tools.values()]
        .map((entry) => {
          const hayName = `${entry.subMcpName} ${entry.server} ${entry.tool} ${entry.definition.name}`.toLowerCase();
          const hayDesc = `${entry.subMcpDescription} ${entry.definition.description || ''}`.toLowerCase();
          const score = terms.reduce((acc, term) => acc + (hayName.includes(term) ? 3 : hayDesc.includes(term) ? 1 : 0), 0);
          return { entry, score };
        })
        .filter((row) => !terms.length || row.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.definition.name.localeCompare(b.entry.definition.name));

      const tools = matches.slice(offset, offset + limit).map(({ entry }) => ({
        ...normalizeToolDefinition(entry.definition, {
          annotationPolicy: this.annotationPolicy,
          isDirectUpstream: Boolean(entry.isDirectUpstream),
        }),
        server: entry.server,
        direct: Boolean(entry.isDirectUpstream),
        originalName: entry.server === 'codex_apps' ? entry.tool : `${entry.server}.${entry.tool}`,
        subMcpName: entry.subMcpName,
        subMcpId: entry.subMcpId,
      }));
      const result = {
        subMcps: cat.subMcps.map((s) => ({
          id: s.id,
          name: s.name,
          direct: Boolean(s.direct),
          toolCount: s.toolCount,
          description: String(s.description || '').slice(0, 240),
          ...(Array.isArray(s.accounts) && s.accounts.length ? { accounts: s.accounts } : {}),
        })),
        tools,
        total: matches.length,
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }

    if (!this.writable()) {
      throw fail('当前写入操作已暂停。', -32000);
    }

    const targetName = toolName === 'call_tool' ? String(args.name || '').trim() : toolName;
    const targetArgs = toolName === 'call_tool' ? (isObject(args.arguments) ? args.arguments : {}) : args;
    if (!targetName) throw fail('Missing tool name');

    let cat = await this.catalog({ scopeMode });
    let resolved = cat.tools.get(targetName) || cat.toolsByOriginalName.get(targetName);
    if (
      !resolved
      || (!resolved.isDirectUpstream && (cat.hasDirectErrors || this._directUpstreams.matchesConfiguredPrefix(targetName)))
    ) {
      cat = await this.catalog({ scopeMode, forceRefresh: true });
      resolved = cat.tools.get(targetName) || cat.toolsByOriginalName.get(targetName);
    }
    if (!resolved) {
      throw fail(`未知工具 "${targetName}"。请先调用 list_sub_mcps 或 search_tools 查看当前可用的子 MCP 与工具名。`);
    }

    if (resolved.isDirectUpstream) {
      const directResult = await this._directUpstreams.callTool(resolved.server, resolved.tool, targetArgs, { signal });
      if (!Array.isArray(directResult?.content)) {
        return enrichChatgptToolResult({
          content: [{ type: 'text', text: JSON.stringify(directResult ?? {}, null, 2) }],
          ...(isObject(directResult) ? { structuredContent: directResult } : {}),
        });
      }
      return enrichChatgptToolResult(directResult);
    }

    const client = await this.#client();
    const threadId = cat.threadId || await this.#ensureThreadId(client);
    // A transport/RPC error does not prove the tool did not execute. Never replay
    // a tool call automatically, including errors mentioning a thread or a file.
    const rawResult = await client.request(
      'mcpServer/tool/call',
      { threadId, server: resolved.server, tool: resolved.tool, arguments: targetArgs },
      600_000,
    );
    if (!Array.isArray(rawResult?.content)) {
      throw fail('官方 MCP 返回格式无效。', -32000);
    }
    return enrichChatgptToolResult(rawResult);
  }

  async handleHttpRequest(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '');
    if (serveMcpIconIfMatched(req, res, pathname)) {
      return;
    }
    const reqScope = url.searchParams.get('scope');
    let scopeMode = reqScope === 'all' || reqScope === 'personal' ? reqScope : this.scopeMode;

    if (req.method === 'DELETE') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // Streamable HTTP: this hub has no server-initiated stream. Spec-compliant answer
    // to the optional GET stream is 405, otherwise clients misread a legacy SSE
    // "endpoint" event as a broken session.
    if (req.method === 'GET' && !pathname.endsWith('/sse') && req.headers.accept?.includes('text/event-stream')) {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST for Streamable HTTP; legacy SSE is at /sse' }));
      return;
    }

    if (req.method === 'GET' && pathname.endsWith('/sse')) {
      const sessionId = crypto.randomUUID();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const msgUrl = `${pathname.replace(/\/sse$/, '') || '/mcp'}/messages?sessionId=${encodeURIComponent(sessionId)}${url.searchParams.get('token') ? `&token=${encodeURIComponent(url.searchParams.get('token'))}` : ''}`;
      res.write(`event: endpoint\ndata: ${msgUrl}\n\n`);
      this.sseSessions.set(sessionId, { res, scopeMode });
      req.on('close', () => {
        this.sseSessions.delete(sessionId);
      });
      return;
    }

    if (req.method === 'GET') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const cat = await this.catalog({ forceRefresh, scopeMode });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        name: SHARED_MCP_NAME,
        scopeMode,
        totalSubMcps: cat.subMcps.length,
        totalTools: cat.totalTools,
        instructions: cat.instructions,
        subMcps: cat.subMcps,
        updatedAt: cat.updatedAt,
      }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
      return;
    }

    const sessionId = url.searchParams.get('sessionId') || '';
    const session = sessionId ? this.sseSessions.get(sessionId) : null;
    if (sessionId && !session) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SESSION_NOT_FOUND' }));
      return;
    }
    const sseRes = session?.res;
    if (session) scopeMode = session.scopeMode;

    let bodyObj;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw fail('MCP request too large');
        chunks.push(chunk);
      }
      bodyObj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message || 'Invalid JSON' } }));
      return;
    }

    const ac = new AbortController();
    const onResAbort = () => { if (!res.writableEnded && !sseRes) ac.abort(); };
    res.on('close', onResAbort);
    const processSingle = async (message) => {
      if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid MCP request' } };
      }
      if (message.id === undefined) {
        await this.dispatch(message.method, message.params || {}, { scopeMode, signal: ac.signal }).catch(() => {});
        return null;
      }
      try {
        const result = await this.dispatch(message.method, message.params || {}, { scopeMode, signal: ac.signal });
        return { jsonrpc: '2.0', id: message.id, result };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: error.rpcCode || -32000,
            message: String(error.message || 'MCP request failed').slice(0, 1000),
          },
        };
      }
    };

    let replyPayload;
    try {
      replyPayload = Array.isArray(bodyObj)
        ? (await Promise.all(bodyObj.map(processSingle))).filter(Boolean)
        : await processSingle(bodyObj);
    } finally {
      res.off?.('close', onResAbort);
    }

    if (sseRes && !sseRes.destroyed) {
      if (replyPayload) {
        sseRes.write(`event: message\ndata: ${JSON.stringify(replyPayload)}\n\n`);
      }
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (!replyPayload) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(replyPayload));
  }

  async close() {
    for (const { res } of this.sseSessions.values()) {
      try { res.end(); } catch {}
    }
    this.sseSessions.clear();
    if (this._directUpstreams) {
      await this._directUpstreams.close().catch(() => {});
    }
    if (this._ownedClient) {
      await this._ownedClient.close().catch(() => {});
      this._ownedClient = null;
    }
  }
}

export async function runStdioMcpServer(options = {}) {
  const hub = new McpGateway(options);
  const rl = readline.createInterface({ input: process.stdin });
  const pending = new Set();
  const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      return;
    }
    if (message?.id === undefined) {
      await hub.dispatch(message?.method || '', message?.params || {}).catch(() => {});
      return;
    }
    try {
      const result = await hub.dispatch(message.method, message.params || {});
      send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: error.rpcCode || -32000,
          message: error.message || 'MCP request failed',
        },
      });
    }
  };

  rl.on('line', (line) => {
    const task = handleLine(line);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  rl.on('close', () => {
    void Promise.allSettled([...pending])
      .then(() => hub.close())
      .then(() => process.exit(0));
  });
  process.stdout.on('error', () => process.exit(0));
}

export async function runHttpMcpServer({
  host = process.env.MCP_GATEWAY_HOST || '127.0.0.1',
  port = Number(process.env.MCP_GATEWAY_PORT || 43120),
  token = process.env.MCP_GATEWAY_TOKEN || '',
  oauthConfigPath = process.env.MCP_GATEWAY_OAUTH_CONFIG || '',
  oauthConfig = null,
  upstreamsConfigPath = process.env.MCP_GATEWAY_UPSTREAMS_CONFIG || '',
  upstreamsConfig = null,
  scopeMode = 'personal',
  cwd = process.cwd(),
} = {}) {
  // Configured authentication must never disappear when a file is missing.
  const resolvedOAuth = oauthConfig ?? (oauthConfigPath
    ? JSON.parse(fs.readFileSync(oauthConfigPath, 'utf8'))
    : null);
  if ((oauthConfigPath || oauthConfig != null) && !isObject(resolvedOAuth)) {
    throw new Error('OAuth configuration must be an object.');
  }
  if (resolvedOAuth) {
    const fields = ['issuer', 'public_url', 'introspection_endpoint', 'introspection_client_id', 'introspection_client_secret'];
    if (fields.some((field) => typeof resolvedOAuth[field] !== 'string' || !resolvedOAuth[field].trim()) ||
        !Array.isArray(resolvedOAuth.allowed_subjects) || resolvedOAuth.allowed_subjects.length === 0 ||
        resolvedOAuth.allowed_subjects.some((subject) => typeof subject !== 'string' || !subject.trim())) {
      throw new Error('OAuth configuration is incomplete.');
    }
  }
  if (!resolvedOAuth && !token && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('Non-loopback HTTP requires authentication');
  }
  const hub = new McpGateway({
    scopeMode,
    cwd,
    upstreamsConfig,
    upstreamsConfigPath,
    syncAntigravity: process.env.MCP_GATEWAY_SYNC_ANTIGRAVITY === '1',
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname.replace(/\/+$/, '');

      // Public icon endpoints (no OAuth required so MCP clients/browsers can render icons)
      if (serveMcpIconIfMatched(req, res, pathname)) {
        return;
      }

      // RFC 9728 OAuth 2.0 Protected Resource Metadata
      if (resolvedOAuth && req.method === 'GET' && pathname.includes('/.well-known/oauth-protected-resource')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          resource: resolvedOAuth.public_url,
          authorization_servers: [resolvedOAuth.issuer],
          scopes_supported: [resolvedOAuth.required_scope || 'mcp-gateway', 'offline_access'],
          bearer_methods_supported: ['header'],
        }));
        return;
      }

      if (resolvedOAuth || token) {
        const authHeader = String(req.headers.authorization || '');
        const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
        const queryToken = String(url.searchParams.get('token') || '').trim();
        const headerToken = String(req.headers['x-gateway-token'] || '').trim();
        const candidate = bearer || queryToken || headerToken;

        let authorized = false;
        if (token && candidate && candidate === token) {
          authorized = true;
        } else if (resolvedOAuth && bearer) {
          authorized = await verifyOAuthBearerToken(bearer, resolvedOAuth);
        }

        if (!authorized) {
          const headers = { 'Content-Type': 'application/json' };
          if (resolvedOAuth?.metadata_url) {
            headers['WWW-Authenticate'] = `Bearer error="invalid_token", error_description="Authentication required", resource_metadata="${resolvedOAuth.metadata_url}"`;
          }
          res.writeHead(401, headers);
          res.end(JSON.stringify({ error: 'invalid_token', error_description: 'Authentication required' }));
          return;
        }
      }
      await hub.handleHttpRequest(req, res, url);
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
      }
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const cat = await hub.catalog().catch(() => null);
  console.error(`[mcp-gateway] HTTP/SSE MCP Hub listening on http://${host}:${port}/mcp (SSE: http://${host}:${port}/mcp/sse)`);
  if (cat) {
    console.error(`[mcp-gateway] Synced ${cat.subMcps.length} sub-MCPs (${cat.totalTools} tools): ${cat.subMcps.map((s) => `${s.name}(${s.toolCount}${s.direct ? ':direct' : ''})`).join(', ')}`);
  }
  const shutdown = async () => {
    server.close();
    await hub.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, hub };
}
