// Cursor values belong to the upstream. A page size is a transport detail,
// never a bound on the number of tools or servers a client can discover.
async function* catalogPages(loadPage, field) {
  const seen = new Set();
  let cursor;
  for (;;) {
    const result = await loadPage(cursor ? { cursor } : {});
    if (!Array.isArray(result?.[field])) {
      throw Object.assign(new Error('Invalid MCP catalog page'), { rpcCode: -32000 });
    }
    yield result[field];
    const next = result.nextCursor;
    if (next == null || next === '') return;
    if (typeof next !== 'string' || seen.has(next)) {
      throw Object.assign(new Error('Invalid or repeated MCP catalog cursor'), { rpcCode: -32000 });
    }
    seen.add(next);
    cursor = next;
  }
}

export async function collectMcpPages(loadPage, field = 'data') {
  const items = [];
  for await (const page of catalogPages(loadPage, field)) {
    for (const item of page) items.push(item);
  }
  return items;
}

export async function findMcpServer(loadPage, name) {
  for await (const page of catalogPages(loadPage, 'data')) {
    const server = page.find(item => item?.name === name);
    if (server) return server;
  }
  return null;
}
