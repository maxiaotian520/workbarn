import { useEffect } from 'react';
import { refreshManagedAgentCatalogAndAssistants } from '@/renderer/hooks/agent/useManagedAgents';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { acpConversation } from '@/common/adapter/ipcBridge';
import { configService } from '@/common/config/configService';
import type { RoutedSend } from '@/common/platformTypes';

/** Initialize only the platform's builtin native agent; leave user-defined command overrides intact. */
export default function NativeBootstrap(): null {
  const { t } = useTranslation();
  useEffect(() => {
    const handler = (): void => {
      Message.warning(t('update.workbarn.memoryUnavailable'));
    };
    window.addEventListener('workbarn-memory-warning', handler);
    return () => window.removeEventListener('workbarn-memory-warning', handler);
  }, [t]);
  useEffect(() => {
    const handler = (event: Event): void => {
      const routed = (event as CustomEvent<RoutedSend>).detail;
      if (!routed) return;
      Message.info({
        content: t('update.workbarn.routing.notice', {
          allocation: [routed.modelLabel || routed.model, routed.effort].filter(Boolean).join(' · '),
          reason: routed.reason,
        }),
        duration: 3000,
      });
    };
    window.addEventListener('workbarn-route', handler);
    return () => window.removeEventListener('workbarn-route', handler);
  }, [t]);
  useEffect(() => {
    let cancelled = false;
    const initialise = async (): Promise<void> => {
      if (!window.workbarnAPI) return;
      await configService.whenReady();
      if (cancelled) return;
      const setup = (await window.workbarnAPI.request('nativeSetup')) as {
        command: string;
        original: string;
        legacyCommand?: string;
        model: string;
      };
      const agents = await acpConversation.getManagedAgents.invoke();
      const claude = agents.find(
        (agent) => agent.agent_source !== 'custom' && (agent.backend === 'claude' || agent.name === 'Claude Code')
      );
      if (claude) {
        const override = await acpConversation.getAgentOverrides.invoke({ id: claude.id });
        if (override.env_override.find((entry) => entry.name === 'CLAUDE_CODE_DISABLE_AUTO_MEMORY')?.value !== '1') {
          await acpConversation.setAgentOverrides.invoke({
            id: claude.id,
            command_override: override.command_override,
            env_override: [
              ...override.env_override.filter((entry) => entry.name !== 'CLAUDE_CODE_DISABLE_AUTO_MEMORY'),
              { name: 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', value: '1' },
            ],
          });
        }
      }
      const codex = agents.find(
        (agent) =>
          agent.agent_source !== 'custom' &&
          (agent.backend === 'codex' || agent.name === 'Codex CLI' || agent.name === 'Codex')
      );
      if (!codex || cancelled) return;
      const existing = await acpConversation.getAgentOverrides.invoke({ id: codex.id });
      const normalize = (value: string): string => value.replaceAll('\\', '/').toLowerCase();
      if (
        existing.command_override &&
        normalize(existing.command_override) !== normalize(setup.command) &&
        normalize(existing.command_override) !== normalize(setup.original) &&
        normalize(existing.command_override) !== normalize(setup.legacyCommand || '')
      )
        return;
      if (normalize(existing.command_override || '') === normalize(setup.command)) return;
      const env = [...existing.env_override];
      if (!env.some((entry) => entry.name === 'WORKBARN_NATIVE_CODEX_MODEL'))
        env.push({ name: 'WORKBARN_NATIVE_CODEX_MODEL', value: setup.model });
      await acpConversation.setAgentOverrides.invoke({
        id: codex.id,
        command_override: setup.command,
        env_override: env,
      });
    };
    void initialise()
      .then(async () => {
        if (!cancelled && window.workbarnAPI) await refreshManagedAgentCatalogAndAssistants();
      })
      .catch((error: Error) => console.error('Workbarn native setup:', error.message));
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
