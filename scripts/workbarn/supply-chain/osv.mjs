// Asks osv.dev (Google's open database; its MAL- entries are the OpenSSF list of malicious packages).
// Only public package names and versions are sent.
const API = 'https://api.osv.dev/v1';

async function json(url, init, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
}

/** Advisory ids per package, in the order given. Throws when the database cannot be reached: no answer is not "clean". */
export async function advisoryIds(packages) {
  const results = [];
  for (let start = 0; start < packages.length; start += 500) {
    const part = packages.slice(start, start + 500);
    const ids = part.map(() => []);
    let pending = part.map((item, index) => ({ item, index, token: undefined }));
    while (pending.length) {
      const queries = pending.map(({ item, token }) => ({
        package: { ecosystem: item.ecosystem, name: item.name },
        version: item.version,
        ...(token ? { page_token: token } : {}),
      }));
      const body = await json(`${API}/querybatch`, { method: 'POST', body: JSON.stringify({ queries }) });
      const next = [];
      body.results.forEach((result, position) => {
        const { item, index } = pending[position];
        ids[index].push(...(result.vulns ?? []).map((entry) => entry.id));
        if (result.next_page_token) next.push({ item, index, token: result.next_page_token });
      });
      pending = next;
    }
    results.push(...ids);
  }
  return results;
}

export const isMalicious = (id) => id.startsWith('MAL-');

/** Details of advisories: severity, summary and the version that fixes it. */
export async function advisoryDetails(ids) {
  const queue = [...new Set(ids)];
  const details = new Map();
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      while (queue.length) {
        const id = queue.pop();
        const entry = await json(`${API}/vulns/${id}`);
        details.set(id, {
          id,
          aliases: entry.aliases ?? [],
          summary: entry.summary ?? (entry.details ?? '').split('\n')[0].slice(0, 160),
          severity: entry.database_specific?.severity ?? entry.severity?.[0]?.score ?? 'UNKNOWN',
          withdrawn: Boolean(entry.withdrawn),
          fixed: (entry.affected ?? []).flatMap((a) =>
            (a.ranges ?? []).flatMap((r) => (r.events ?? []).map((e) => e.fixed).filter(Boolean))
          ),
        });
      }
    })
  );
  return details;
}
