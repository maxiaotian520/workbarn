import type { IntelOp, IntelRequests } from '@/common/types/intelligence';

/** The Intelligence module lives in the desktop's main process; the web version has no way to reach it. */
export const hasIntelApi = (): boolean => typeof window !== 'undefined' && Boolean(window.workbarnAPI);

export async function requestIntel<Op extends IntelOp>(
  op: Op,
  payload: IntelRequests[Op]['payload']
): Promise<IntelRequests[Op]['answer']> {
  const api = window.workbarnAPI;
  if (!api) throw new Error('The Intelligence module needs the desktop version');
  return (await api.request('intelligence', { op, ...payload })) as IntelRequests[Op]['answer'];
}
