/** Calls to the running daemon's HTTP API, for the CLI and the MCP server. */
export const api = () => `http://127.0.0.1:${process.env.FOURTHEYE_PORT ?? 7457}`;

export function authHeaders() {
  return process.env.FOURTHEYE_TOKEN ? { authorization: `Bearer ${process.env.FOURTHEYE_TOKEN}` } : {};
}

export async function call(method, route, body) {
  const headers = { 'content-type': 'application/json', ...authHeaders() };
  const res = await fetch(`${api()}${route}`, { method, headers, body: body && JSON.stringify(body) }).catch(() => {
    throw new Error(`fourtheye is not running at ${api()} (start it with: fourtheye run)`);
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
  return out;
}
