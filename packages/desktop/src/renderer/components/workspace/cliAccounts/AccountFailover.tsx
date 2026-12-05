import { useEffect, useMemo, useRef } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { CliEngine } from '@/common/platformTypes';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import type { AgentThread } from '@/renderer/components/agentThread/useAgentThread';
import type { Part } from '@/renderer/components/agentThread/agentThread';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import { MANAGED_AGENTS_SWR_KEY, fetchManagedAgents } from '@/renderer/utils/model/agentTypes';
import { cliAccounts, isQuotaFrame, nextAccount, type CliAccount } from './cliAccounts';

const engineOf = (backend: string | undefined): CliEngine | null =>
  backend === 'claude' || backend === 'codex' ? backend : null;

/** The CLI login a part ran on (recorded by the backend when the part was created). */
const partAgentId = (part: Part): string | undefined =>
  (part.conversation.extra as { agent_id?: unknown } | undefined)?.agent_id as string | undefined;

/**
 * The account and agent that continue a conversation whose newest part ran out of usage: the next login of the same
 * CLI that no part of this conversation has used yet. `undefined` when every login was tried.
 */
export function failoverTarget(input: {
  parts: Part[];
  accounts: CliAccount[];
  agents: Assistant[];
}): { account: CliAccount; agent: Assistant } | undefined {
  const { parts, accounts, agents } = input;
  const last = parts[parts.length - 1];
  const engine = engineOf(last?.backend);
  if (!last || !engine) return undefined;
  const pool = accounts.filter((account) => account.engine === engine);
  const current = partAgentId(last) ?? pool.find((account) => account.dir === null)?.agentId;
  if (!current) return undefined;
  const tried = parts.map(partAgentId).filter((id): id is string => Boolean(id));
  const account = nextAccount(pool, engine, current, tried);
  const agent = account && agents.find((row) => row.agent_id === account.agentId);
  return account && agent ? { account, agent } : undefined;
}

/** The user's latest request in a part (what the next account answers). */
export const latestRequest = (messages: TMessage[]): string => {
  const rows = messages.toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const text = rows[index].position === 'right' ? messageText(rows[index]) : null;
    if (text) return text;
  }
  return '';
};

/**
 * Watches the answering part of a Claude Code / Codex conversation. When its login runs out of usage and the CLI has
 * another login, the same conversation continues on that login (an agent switch, see `useAgentThread`): it gets the
 * conversation so far and the latest request again, and the screen says so. Each part fails over at most once.
 */
export default function AccountFailover({ thread }: { thread: AgentThread }): null {
  const { t } = useTranslation();
  const { data: managed } = useSWR(MANAGED_AGENTS_SWR_KEY, fetchManagedAgents);
  const accounts = useMemo(() => cliAccounts(managed ?? []), [managed]);
  const handled = useRef(new Set<string>());
  const { parts, last, agents, handOffTo } = thread;
  const ready = Boolean(parts && last && engineOf(last.backend) && accounts.length > 1);

  useEffect(() => {
    if (!ready || !parts || !last) return undefined;
    return ipcBridge.acpConversation.responseStream.on((message) => {
      if (message.conversation_id !== last.id || handled.current.has(last.id) || !isQuotaFrame(message)) return;
      handled.current.add(last.id);
      const target = failoverTarget({ parts, accounts, agents });
      if (!target) {
        Message.warning(t('update.workbarn.accountAllExhausted'));
        return;
      }
      void ipcBridge.database.getConversationMessages
        .invoke({ conversation_id: last.id, limit: 200 })
        .then((page) => handOffTo(target.agent, { input: latestRequest(page.items), files: [] }))
        .then(() => Message.info(t('update.workbarn.accountSwitched', { name: target.account.name })))
        .catch((error: Error) => Message.error(t('update.workbarn.accountSwitchFailed', { error: error.message })));
    });
  }, [ready, parts, last, accounts, agents, handOffTo, t]);
  return null;
}
