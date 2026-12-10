/** Calls to the running daemon's HTTP API, for the CLI and the MCP server. */
const api = () => `http://127.0.0.1:${process.env.LOOKOUT_PORT ?? 7457}`;

export async function call(method, route, body) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.LOOKOUT_TOKEN) headers.authorization = `Bearer ${process.env.LOOKOUT_TOKEN}`;
  const res = await fetch(`${api()}${route}`, { method, headers, body: body && JSON.stringify(body) }).catch(() => {
    throw new Error(`lookout is not running at ${api()} (start it with: lookout run)`);
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
  return out;
}
