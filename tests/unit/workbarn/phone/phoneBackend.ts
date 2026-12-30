import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Answer = { status?: number; data?: unknown };

/** A stand-in for the local backend that answers from a table and notes every request that would change something. */
export async function startBackend(answers: Record<string, unknown>) {
  const writes: Array<{ path: string; body: unknown }> = [];
  const reads: string[] = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const url = request.url ?? '';
    if (request.method === 'GET') reads.push(url);
    else if (request.headers['content-type']?.startsWith('multipart/')) writes.push({ path: url, body });
    else writes.push({ path: url, body: JSON.parse(body || 'null') });
    // As WorkbarnCore does: the running agent's model is changed with `/config-options` only.
    const change = request.method === 'PATCH' ? (JSON.parse(body || 'null')?.extra ?? {}) : {};
    const refused = 'current_model_id' in change || 'current_mode_id' in change;
    const key = Object.keys(answers)
      .filter((path) => url === path || url.startsWith(path + '?'))
      .toSorted((a, b) => b.length - a.length)[0];
    const found = key === undefined ? undefined : answers[key];
    const answer: Answer =
      found && typeof found === 'object' && 'status' in found && 'data' in found ? (found as Answer) : { data: found };
    const known = !refused && (key !== undefined || request.method === 'POST');
    response.writeHead(refused ? 400 : known ? (answer.status ?? 200) : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ success: known, data: answer.data ?? null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    writes,
    reads,
    answers,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
