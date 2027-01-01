/** Calls to the running daemon's HTTP API, for the CLI and the MCP server. */
import { apiToken } from './state.js';

export const api = () => `http://127.0.0.1:${process.env.FOURTHEYE_PORT ?? 7457}`;

export function authHeaders() {
  const token = apiToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

export async function call(method, route, body, { agent } = {}) {
  const headers = { 'content-type': 'application/json', ...authHeaders(), ...(agent && { 'x-fourtheye-agent': agent }) };
  const res = await fetch(`${api()}${route}`, { method, headers, body: body && JSON.stringify(body) }).catch(() => {
    throw new Error(`fourtheye is not running at ${api()} (start it with: fourtheye run)`);
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
  return out;
}
