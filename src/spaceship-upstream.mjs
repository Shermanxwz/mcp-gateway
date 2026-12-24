// Direct Spaceship REST API v1 upstream MCP driver (zero OAuth dependency)
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_SPACESHIP_BASE_URL = 'https://spaceship.dev/api/v1';

const DNS_RECORD_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['A', 'AAAA', 'CNAME', 'ALIAS', 'NS', 'PTR', 'TXT', 'MX', 'CAA', 'SRV', 'TLSA', 'HTTPS', 'SVCB'],
      description: 'DNS record type.',
    },
    name: { type: 'string', description: 'Host label excluding domain ("@" for apex, "*" for wildcard).' },
    address: { type: 'string', description: 'IPv4/IPv6 address (for A/AAAA).' },
    cname: { type: 'string', description: 'Target hostname (for CNAME).' },
    aliasName: { type: 'string', description: 'Target hostname (for ALIAS).' },
    nameserver: { type: 'string', description: 'Nameserver host (for NS).' },
    pointer: { type: 'string', description: 'PTR domain name.' },
    value: { type: 'string', description: 'TXT or CAA value.' },
    exchange: { type: 'string', description: 'Mail server host (for MX).' },
    preference: { type: 'integer', description: 'MX priority (0-65535).' },
    flag: { type: 'integer', description: 'CAA flag (0 or 128).' },
    tag: { type: 'string', enum: ['issue', 'issuewild', 'iodef'] },
    service: { type: 'string' },
    protocol: { type: 'string' },
    priority: { type: 'integer' },
    weight: { type: 'integer' },
    port: { type: ['integer', 'string', 'null'] },
    target: { type: 'string' },
    usage: { type: 'integer' },
    selector: { type: 'integer' },
    matching: { type: 'integer' },
    associationData: { type: 'string' },
    svcPriority: { type: 'integer' },
    targetName: { type: 'string' },
    scheme: { type: ['string', 'null'] },
    svcParams: { type: 'string' },
    ttl: { type: 'integer', minimum: 60, maximum: 3600, description: 'TTL in seconds (60-3600).' },
  },
  required: ['type', 'name'],
  additionalProperties: true,
};

export const SPACESHIP_TOOLS = [
  {
    name: 'async_operation_get',
    title: 'Get Async Operation Status',
    description: 'Retrieves the details of any async operation by its operationId, including its status and any associated details.',
    inputSchema: {
      type: 'object',
      properties: {
        operationId: { type: 'string', maxLength: 100, description: 'ID of the async operation to poll.' },
      },
      required: ['operationId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'contacts_get',
    title: 'Get Contact',
    description: 'Read details of the contact by contact ID.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string', description: 'Unique ID of the contact to retrieve.' },
      },
      required: ['contactId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'contacts_list',
    title: 'List Contacts',
    description: 'List all contacts saved under the account (discovered across domains and saved contacts), with take/skip/orderBy paging.',
    inputSchema: {
      type: 'object',
      properties: {
        take: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        skip: { type: 'integer', minimum: 0, default: 0 },
        orderBy: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string', enum: ['name', '-name', 'email', '-email', 'organization', '-organization'] },
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'contacts_save',
    title: 'Save Contact',
    description: 'Creates or updates contact details and returns the generated contact ID.',
    inputSchema: {
      type: 'object',
      properties: {
        firstName: { type: 'string', minLength: 1, maxLength: 64 },
        lastName: { type: 'string', minLength: 1, maxLength: 64 },
        email: { type: 'string', maxLength: 254 },
        address1: { type: 'string', minLength: 1, maxLength: 128 },
        city: { type: 'string', minLength: 1, maxLength: 64 },
        country: { type: 'string', minLength: 2, maxLength: 2 },
        phone: { type: 'string', minLength: 1, maxLength: 32 },
        organization: { type: 'string', minLength: 1, maxLength: 128 },
        address2: { type: 'string', minLength: 1, maxLength: 128 },
        stateProvince: { type: 'string', minLength: 1, maxLength: 64 },
        postalCode: { type: 'string', minLength: 1, maxLength: 16 },
        phoneExt: { type: 'string', minLength: 1, maxLength: 16 },
        fax: { type: 'string', minLength: 1, maxLength: 32 },
        faxExt: { type: 'string', minLength: 1, maxLength: 16 },
        taxNumber: { type: 'string', minLength: 1, maxLength: 32 },
      },
      required: ['firstName', 'lastName', 'email', 'address1', 'city', 'country', 'phone'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dns_records_delete',
    title: 'Delete DNS Records',
    description: 'Delete custom DNS resource records for a domain in this Spaceship account.',
    inputSchema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 1, maxLength: 253 },
        records: { type: 'array', minItems: 1, maxItems: 500, items: DNS_RECORD_ITEM_SCHEMA },
      },
      required: ['domainName', 'records'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dns_records_get',
    title: 'Get DNS Records',
    description: 'Lists the DNS resource records of a domain in this account, a page at a time.',
    inputSchema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 1, maxLength: 253 },
        take: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        skip: { type: 'integer', minimum: 0, default: 0 },
        orderBy: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1 } },
      },
      required: ['domainName'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dns_records_save',
    title: 'Save DNS Records',
    description: 'Add custom DNS resource records or update TTL for a domain in this Spaceship account.',
    inputSchema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 1, maxLength: 253 },
        records: { type: 'array', minItems: 1, maxItems: 500, items: DNS_RECORD_ITEM_SCHEMA },
        force: { type: 'boolean' },
      },
      required: ['domainName', 'records'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'domain_purchase_link',
    title: 'Get Domain Purchase Links',
    description: 'Prepare Spaceship checkout/search links for one or more domains so the customer can review and buy them in their browser without charging the account.',
    inputSchema: {
      type: 'object',
      properties: {
        years: { type: 'integer', minimum: 1, maximum: 10 },
        autoRenew: { type: 'boolean' },
        contacts: {
          type: 'object',
          properties: {
            registrant: { type: 'string' },
            admin: { type: 'string' },
            tech: { type: 'string' },
            billing: { type: 'string' },
            attributes: { type: ['array', 'null'], items: { type: 'string' } },
          },
          required: ['registrant'],
          additionalProperties: false,
        },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              domain: { type: 'string', minLength: 1, maxLength: 253 },
              years: { type: 'integer', minimum: 1, maximum: 10 },
              autoRenew: { type: 'boolean' },
              contacts: { type: 'object', additionalProperties: true },
            },
            required: ['domain'],
            additionalProperties: false,
          },
        },
      },
      required: ['contacts', 'items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'domain_set_contacts',
    title: 'Set Domain Contacts',
    description: 'Allows the modification of domain name contacts.',
    inputSchema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 1, maxLength: 253 },
        registrant: { type: 'string' },
        admin: { type: ['string', 'null'] },
        tech: { type: ['string', 'null'] },
        billing: { type: ['string', 'null'] },
        attributes: { type: ['array', 'null'], items: { type: 'string' } },
      },
      required: ['domainName', 'registrant'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'domain_set_nameservers',
    title: 'Set Domain Nameservers',
    description: 'Change a domain registrar-level nameservers ("basic" or "custom" with 2-12 hosts).',
    inputSchema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 1, maxLength: 253 },
        provider: { type: 'string', enum: ['basic', 'custom'] },
        hosts: { type: 'array', minItems: 2, maxItems: 12, items: { type: 'string' } },
      },
      required: ['domainName', 'provider'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'domains_check_availability',
    title: 'Check Domain Availability',
    description: 'Check domain availability and pricing for 1-20 domain names.',
    inputSchema: {
      type: 'object',
      properties: {
        domains: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 253 } },
      },
      required: ['domains'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'domains_list',
    title: 'List Domains',
    description: 'Lists the domain names registered in this Spaceship account, or fetches a single domain when `domain` is passed.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', minLength: 1, maxLength: 253 },
        take: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        skip: { type: 'integer', minimum: 0, default: 0 },
        orderBy: {
          type: 'array',
          maxItems: 4,
          items: {
            type: 'string',
            enum: ['name', '-name', 'unicodeName', '-unicodeName', 'registrationDate', '-registrationDate', 'expirationDate', '-expirationDate'],
          },
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function toAsciiDomain(name) {
  const raw = String(name || '').trim();
  if (!raw) throw Object.assign(new Error('Domain name is required'), { rpcCode: -32602 });
  try {
    return new URL(`http://${raw}`).hostname;
  } catch {
    return raw.toLowerCase();
  }
}

function wrapResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export class SpaceshipApiUpstream {
  constructor({
    baseUrl = DEFAULT_SPACESHIP_BASE_URL,
    apiKey = '',
    apiSecret = '',
    contactsStorePath = '',
    fetchImpl = fetch,
  } = {}) {
    if (!apiKey || !apiSecret) {
      throw new Error('Spaceship API upstream requires apiKey and apiSecret');
    }
    this.baseUrl = String(baseUrl || DEFAULT_SPACESHIP_BASE_URL).replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.contactsStorePath = contactsStorePath;
    this.fetchImpl = fetchImpl;
  }

  listTools() {
    return SPACESHIP_TOOLS.map((t) => ({ ...t }));
  }

  async #request(method, relPath, { query = null, body = undefined } = {}) {
    const url = new URL(`${this.baseUrl}${relPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) {
          for (const item of v) url.searchParams.append(k, String(item));
        } else {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const headers = {
      'X-API-Key': this.apiKey,
      'X-API-Secret': this.apiSecret,
      Accept: 'application/json',
      'User-Agent': 'mcp-gateway/1.1',
    };
    let payloadBody;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payloadBody = JSON.stringify(body);
    }
    const resp = await this.fetchImpl(url.toString(), {
      method,
      headers,
      body: payloadBody,
      signal: AbortSignal.timeout(30_000),
    });
    const asyncOpId = resp.headers.get('spaceship-async-operationid') || undefined;
    const rawText = await resp.text();
    let parsed = null;
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }
    if (!resp.ok) {
      const detail = parsed?.detail || parsed?.message || rawText.slice(0, 400) || `HTTP ${resp.status}`;
      const err = new Error(`Spaceship API ${method} ${relPath} failed (${resp.status}): ${detail}`);
      err.httpStatus = resp.status;
      err.apiPayload = parsed;
      throw err;
    }
    return { status: resp.status, data: parsed, operationId: asyncOpId };
  }

  async #readSavedContactIds() {
    if (!this.contactsStorePath) return [];
    try {
      const raw = await fs.readFile(this.contactsStorePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.contactIds) ? parsed.contactIds.filter((x) => typeof x === 'string' && x) : [];
    } catch {
      return [];
    }
  }

  async #recordSavedContactId(contactId) {
    if (!this.contactsStorePath || !contactId) return;
    try {
      const existing = await this.#readSavedContactIds();
      const merged = [...new Set([contactId, ...existing])];
      await fs.mkdir(path.dirname(this.contactsStorePath), { recursive: true, mode: 0o700 });
      await fs.writeFile(this.contactsStorePath, `${JSON.stringify({ contactIds: merged }, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // Best-effort local index update
    }
  }

  async callTool(toolName, args = {}) {
    switch (toolName) {
      case 'domains_list': {
        if (args.domain) {
          const domain = toAsciiDomain(args.domain);
          try {
            const { data } = await this.#request('GET', `/domains/${encodeURIComponent(domain)}`);
            return wrapResult({ items: data ? [data] : [], total: data ? 1 : 0 });
          } catch (err) {
            if (err.httpStatus === 404) {
              return wrapResult({ items: [], total: 0, note: 'This domain is not in this account.' });
            }
            throw err;
          }
        }
        const take = Math.min(100, Math.max(1, Number(args.take) || 10));
        const skip = Math.max(0, Number(args.skip) || 0);
        const { data } = await this.#request('GET', '/domains', {
          query: { take, skip, ...(Array.isArray(args.orderBy) && args.orderBy.length ? { orderBy: args.orderBy } : {}) },
        });
        return wrapResult(data || { items: [], total: 0 });
      }

      case 'domains_check_availability': {
        const domains = (Array.isArray(args.domains) ? args.domains : []).map(toAsciiDomain);
        if (!domains.length) throw Object.assign(new Error('domains must contain at least 1 domain'), { rpcCode: -32602 });
        if (domains.length === 1) {
          const { data } = await this.#request('GET', `/domains/${encodeURIComponent(domains[0])}/available`);
          return wrapResult({ domains: data ? [data] : [] });
        }
        const results = [];
        for (let i = 0; i < domains.length; i += 5) {
          const chunk = domains.slice(i, i + 5);
          if (chunk.length === 1) {
            const { data } = await this.#request('GET', `/domains/${encodeURIComponent(chunk[0])}/available`);
            if (data) results.push(data);
          } else {
            const { data } = await this.#request('POST', '/domains/available', { body: { domains: chunk } });
            const items = Array.isArray(data?.domains) ? data.domains : Array.isArray(data) ? data : [];
            results.push(...items);
          }
        }
        return wrapResult({ domains: results });
      }

      case 'dns_records_get': {
        const domain = toAsciiDomain(args.domainName);
        const take = Math.min(500, Math.max(1, Number(args.take) || 100));
        const skip = Math.max(0, Number(args.skip) || 0);
        const { data } = await this.#request('GET', `/dns/records/${encodeURIComponent(domain)}`, {
          query: { take, skip, ...(Array.isArray(args.orderBy) && args.orderBy.length ? { orderBy: args.orderBy } : {}) },
        });
        return wrapResult(data || { items: [], total: 0 });
      }

      case 'dns_records_save': {
        const domain = toAsciiDomain(args.domainName);
        const items = Array.isArray(args.records) ? args.records : [];
        const { status, data, operationId } = await this.#request('PUT', `/dns/records/${encodeURIComponent(domain)}`, {
          body: { force: Boolean(args.force), items },
        });
        return wrapResult({ ok: true, status, saved: items.length, ...(operationId ? { operationId } : {}), ...(data ? { details: data } : {}) });
      }

      case 'dns_records_delete': {
        const domain = toAsciiDomain(args.domainName);
        const records = Array.isArray(args.records) ? args.records : [];
        const { status, data, operationId } = await this.#request('DELETE', `/dns/records/${encodeURIComponent(domain)}`, {
          body: records,
        });
        return wrapResult({ ok: true, status, deleted: records.length, ...(operationId ? { operationId } : {}), ...(data ? { details: data } : {}) });
      }

      case 'domain_set_nameservers': {
        const domain = toAsciiDomain(args.domainName);
        const provider = args.provider;
        const hosts = provider === 'custom' ? (Array.isArray(args.hosts) ? args.hosts : []) : undefined;
        try {
          const current = (await this.#request('GET', `/domains/${encodeURIComponent(domain)}`)).data?.nameservers;
          if (current && current.provider === provider) {
            const curHosts = (current.hosts || []).map((h) => String(h).toLowerCase()).sort();
            const reqHosts = (hosts || []).map((h) => String(h).toLowerCase()).sort();
            if (provider === 'basic' || JSON.stringify(curHosts) === JSON.stringify(reqHosts)) {
              return wrapResult({ ...current, note: 'Already set; nothing changed.' });
            }
          }
        } catch {
          // Proceed to PUT if pre-read fails
        }
        const body = provider === 'custom' ? { provider, hosts } : { provider: 'basic' };
        const { data, operationId } = await this.#request('PUT', `/domains/${encodeURIComponent(domain)}/nameservers`, { body });
        return wrapResult({ ...(data || body), ...(operationId ? { operationId } : {}) });
      }

      case 'domain_set_contacts': {
        const domain = toAsciiDomain(args.domainName);
        const body = { registrant: args.registrant };
        for (const k of ['admin', 'tech', 'billing', 'attributes']) {
          if (args[k] !== undefined && args[k] !== null) body[k] = args[k];
        }
        const { data, operationId } = await this.#request('PUT', `/domains/${encodeURIComponent(domain)}/contacts`, { body });
        return wrapResult({ ...(data || { ok: true }), ...(operationId ? { operationId } : {}) });
      }

      case 'contacts_get': {
        const { data } = await this.#request('GET', `/contacts/${encodeURIComponent(String(args.contactId || ''))}`);
        return wrapResult(data || {});
      }

      case 'contacts_save': {
        const { data } = await this.#request('PUT', '/contacts', { body: args });
        if (data?.contactId) {
          await this.#recordSavedContactId(data.contactId);
        }
        return wrapResult(data || {});
      }

      case 'contacts_list': {
        const contactIds = new Set(await this.#readSavedContactIds());
        const { data: domainPage } = await this.#request('GET', '/domains', { query: { take: 100, skip: 0 } });
        for (const dom of domainPage?.items || []) {
          const c = dom?.contacts || {};
          for (const role of ['registrant', 'admin', 'tech', 'billing']) {
            if (typeof c[role] === 'string' && c[role]) contactIds.add(c[role]);
          }
          if (Array.isArray(c.attributes)) {
            for (const attrId of c.attributes) {
              if (typeof attrId === 'string' && attrId) contactIds.add(attrId);
            }
          }
        }
        const fetched = (await Promise.allSettled(
          [...contactIds].map(async (cid) => {
            const { data } = await this.#request('GET', `/contacts/${encodeURIComponent(cid)}`);
            return { contactId: cid, ...data, name: `${data?.firstName || ''} ${data?.lastName || ''}`.trim() };
          }),
        ))
          .filter((r) => r.status === 'fulfilled')
          .map((r) => r.value);

        const orderBy = Array.isArray(args.orderBy) ? args.orderBy : [];
        if (orderBy.length) {
          fetched.sort((a, b) => {
            for (const rule of orderBy) {
              const desc = rule.startsWith('-');
              const field = desc ? rule.slice(1) : rule;
              const av = String(a[field] || '').toLowerCase();
              const bv = String(b[field] || '').toLowerCase();
              if (av !== bv) return desc ? bv.localeCompare(av) : av.localeCompare(bv);
            }
            return 0;
          });
        }
        const skip = Math.max(0, Number(args.skip) || 0);
        const take = Math.min(100, Math.max(1, Number(args.take) || 10));
        return wrapResult({
          items: fetched.slice(skip, skip + take),
          total: fetched.length,
        });
      }

      case 'async_operation_get': {
        const opId = String(args.operationId || '').replace(/^(?:async|bulk|event):/, '');
        const { data } = await this.#request('GET', `/async-operations/${encodeURIComponent(opId)}`);
        return wrapResult(data || {});
      }

      case 'domain_purchase_link': {
        const items = Array.isArray(args.items) ? args.items : [];
        const links = [];
        for (let i = 0; i < items.length; i += 10) {
          const batch = items.slice(i, i + 10).map((it) => toAsciiDomain(it.domain));
          const queryParam = encodeURIComponent(batch.join(','));
          links.push({
            domains: batch,
            purchaseUrl: `https://www.spaceship.com/domain-search/?query=${queryParam}`,
            years: args.years || 1,
            autoRenew: args.autoRenew !== false,
          });
        }
        return wrapResult({
          links,
          note: 'Open purchaseUrl in your browser to review pricing and complete checkout on Spaceship. Nothing has been charged.',
        });
      }

      default:
        throw Object.assign(new Error(`Unknown Spaceship tool: ${toolName}`), { rpcCode: -32602 });
    }
  }
}
