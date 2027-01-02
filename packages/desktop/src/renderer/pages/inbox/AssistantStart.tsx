import React, { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import { Button, Empty, Input, Select, Tag, Tooltip } from '@arco-design/web-react';
import { Paperclip, Robot, Send, Shield } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import { CLI_EFFORTS, type CliDefaults } from '@/common/platformTypes';
import {
  assistantRuntimeKey,
  CURSOR_DISPLAY_NAME,
  GEMINI_DISPLAY_NAME,
  type Assistant,
} from '@/common/types/agent/assistantTypes';
import { type ChatFileRef, chatFileRefPath, localFileRef, uploadFileRef } from '@/common/types/chatFile';
import AgentModeSelector from '@/renderer/components/agent/AgentModeSelector';
import { permissionLabel } from '@/renderer/components/agent/permissionLevels';
import { AUTO_AGENT_ID, autoStartChoice } from '@/renderer/components/agentThread/autoAgent';
import { TEMP_CHAT_START } from '@/common/chat/agentHandOff';
import { TempChatControl } from '@/renderer/pages/conversation/components/TempChatSwitch';
import { STRONG_SEARCH_KEY, StrongSearchControl } from '@/renderer/pages/conversation/components/StrongSearchSwitch';
import SpeechInputButton from '@/renderer/components/chat/SpeechInputButton';
import type { GuidTeam } from '@/renderer/components/workspace/projectMembers/GuidTeamMembers';
import FilePreview from '@/renderer/components/media/FilePreview';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { useDragUpload } from '@/renderer/hooks/file/useDragUpload';
import { usePasteService } from '@/renderer/hooks/file/usePasteService';
import { allSupportedExts, type FileMetadata } from '@/renderer/services/FileService';
import { iconColors } from '@/renderer/styles/colors';
import {
  buildAgentRuntimeModeState,
  buildAgentRuntimeModelInfo,
  buildAgentRuntimeThoughtLevelOption,
  type AgentRuntimeDerivedOption,
} from '@/renderer/utils/model/agentRuntimeCatalog';
import { usePersistentDraft, writeStoredDraft } from '@/renderer/hooks/chat/useSendBoxDraft';
import { isElectronDesktop } from '@/renderer/utils/platform';
import GuidModelSelector from '@renderer/pages/guid/components/GuidModelSelector';
import type { AcpModelInfo } from '@renderer/pages/guid/types';
import styles from './Inbox.module.css';

// Loaded only where members are offered: many pages import this module (e.g. for `agentLabel`) and should not pull
// in the team member picker.
const GuidTeamMembers = lazy(() => import('@/renderer/components/workspace/projectMembers/GuidTeamMembers'));

/** What the first message starts with: the agent, the model, effort and permission shown, and any attachments. */
export type AssistantChoice = {
  assistant: Assistant;
  request: string;
  model?: string;
  thoughtLevel?: string;
  /** The permission mode picked under the input (absent when the agent offers no modes). */
  mode?: string;
  /** Pasted, dropped or picked files for the first message. */
  files: ChatFileRef[];
  /** "Auto" was picked: Workbarn chooses the agent, model and effort of every message (`withAuto`). */
  auto?: boolean;
  /** Two or more members were picked: the conversation starts as a group chat, `assistant` is its Leader. */
  team?: GuidTeam;
  /** Stored on the new conversation (e.g. Auto's flag and reason). */
  extra?: Record<string, unknown>;
  /** Hidden text added to the first message (e.g. Auto's dispatcher note). */
  note?: string;
};

/**
 * A start choice ready to create. With "Auto" picked: the agent, model and effort Auto chose for the first message,
 * its flags in `extra` and its hidden note; `decisionId` is then handed to `adoptAutoDecision` once the conversation
 * exists. Otherwise the choice as it is.
 */
export async function resolveStartChoice(
  choice: AssistantChoice,
  agents: Assistant[]
): Promise<{ choice: AssistantChoice; decisionId?: string }> {
  if (!choice.auto) return { choice };
  const picked = await autoStartChoice({
    agents,
    assistant: choice.assistant,
    text: choice.request,
    files: choice.files,
  });
  return {
    choice: {
      ...choice,
      assistant: picked.assistant,
      model: picked.model,
      thoughtLevel: picked.thoughtLevel,
      mode: undefined,
      extra: { ...choice.extra, ...picked.extra },
      note: picked.note,
    },
    decisionId: picked.decisionId,
  };
}

/** Hands the first message (text plus attachments) to the chat that opens the new conversation. */
export function saveFirstMessage(conversationId: string, input: string, files: ChatFileRef[] = []): void {
  sessionStorage.setItem(
    `acp_initial_message_${conversationId}`,
    JSON.stringify(files.length ? { input, files } : { input })
  );
}

const AGENT_LABEL: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  cursor: CURSOR_DISPLAY_NAME,
  antigravity: GEMINI_DISPLAY_NAME,
};
/** The agent's name for a conversation's backend. */
export const agentLabel = (backend: string): string => AGENT_LABEL[backend] ?? backend;

/**
 * The effort to show before anything is picked: the CLI's own setting, else the agent's current one, else `medium`.
 * Never simply the first option: that is the lowest and would silently lower the quality of every answer.
 */
export function defaultEffort(
  option: AgentRuntimeDerivedOption | null,
  levels: readonly string[] = [],
  configured?: string
): string {
  const values = option ? option.options.map((item) => item.value) : levels;
  if (configured && values.includes(configured)) return configured;
  if (option?.currentValue) return option.currentValue;
  return values.includes('medium') ? 'medium' : (values[0] ?? '');
}

/** The model to show before anything is picked: the CLI's own setting when offered, else the agent's current one. */
export function defaultModel(info: AcpModelInfo | null, configured?: string): string | null {
  if (configured && info?.available_models.some((row) => row.id === configured)) return configured;
  return info?.current_model_id ?? null;
}

/** "Default (recommended)" says nothing about the model; its description names it ("Opus 5.5 · Best for ..."). */
export function nameDefaultModel(info: AcpModelInfo | null): AcpModelInfo | null {
  if (!info) return null;
  return {
    ...info,
    available_models: info.available_models.map((row) => {
      const name = row.id === 'default' ? row.description?.split('·')[0]?.trim() : undefined;
      return name ? { ...row, label: `${name} (default)` } : row;
    }),
  };
}

/**
 * The model list and effort an agent offers before its conversation exists, with the defaults the start screen shows:
 * the CLI's own setting when offered, else the agent's current one. `effort` is the one the user picked ('' = default).
 */
export function useAgentRuntimeChoice(
  assistant: Assistant | undefined,
  effort: string
): {
  catalog: ReturnType<typeof useManagedAgentRuntimeCatalog>[number] | undefined;
  configured: CliDefaults[keyof CliDefaults] | undefined;
  modelInfo: AcpModelInfo | null;
  thoughtLevel: AgentRuntimeDerivedOption | null;
} {
  const catalogs = useManagedAgentRuntimeCatalog();
  const backend = assistant ? assistantRuntimeKey(assistant) : '';
  const catalog = useMemo(
    () => catalogs.find((row) => row.id === assistant?.agent_id),
    [catalogs, assistant?.agent_id]
  );
  const { data: cliDefaults } = useSWR('workbarn.cliDefaults', async () =>
    window.workbarnAPI ? ((await window.workbarnAPI.request('cliDefaults')) as CliDefaults) : undefined
  );
  const configured = cliDefaults?.[backend as keyof CliDefaults];
  const modelInfo = useMemo(() => {
    const info = nameDefaultModel(buildAgentRuntimeModelInfo(catalog));
    const current = defaultModel(info, configured?.model);
    return info && current
      ? {
          ...info,
          current_model_id: current,
          current_model_label: info.available_models.find((row) => row.id === current)?.label ?? current,
        }
      : info;
  }, [catalog, configured?.model]);
  const thoughtLevel = useMemo<AgentRuntimeDerivedOption | null>(() => {
    const offered = buildAgentRuntimeThoughtLevelOption(catalog);
    const levels = CLI_EFFORTS[backend as 'claude' | 'codex'];
    if (!offered && !levels) return null;
    const option: AgentRuntimeDerivedOption = offered ?? {
      id: 'reasoning_effort',
      category: 'thought_level',
      currentValue: null,
      options: levels.map((value) => ({ value, label: value })),
    };
    return { ...option, currentValue: effort || defaultEffort(offered, levels, configured?.effort) };
  }, [catalog, backend, effort, configured?.effort]);

  return { catalog, configured, modelInfo, thoughtLevel };
}

/**
 * An assistant before its first message, laid out like the chat it becomes: the agent, model and effort on top, the
 * input below. "Send to AI" only talks to the agent; `onDirectSend` (when given) sends the typed text to the other
 * person instead, so the two can never be confused.
 */
export default function AssistantStart({
  agents,
  hint,
  quick,
  placeholder,
  starting,
  onStart,
  onDirectSend,
  agentId: chosenAgentId,
  onAgentChange,
  headerExtra,
  initialRequest,
  draftKey,
  defaultPermission = 'agent',
  withAuto = false,
  withMembers = false,
}: {
  agents: Assistant[];
  hint: string;
  quick: string[];
  placeholder: string;
  starting: boolean;
  onStart: (choice: AssistantChoice) => void;
  onDirectSend?: (text: string) => Promise<boolean>;
  /** The chosen agent, when the parent keeps the choice (the Messages assistant keeps one conversation per agent). */
  agentId?: string | null;
  onAgentChange?: (assistantId: string) => void;
  /** Shown at the right of the agent row (the Messages assistant's history). */
  headerExtra?: React.ReactNode;
  /** Text the input starts with, for the user to edit before sending (remount with a new `key` to change it). */
  initialRequest?: string;
  /** Keeps the unsent text and attachments under this key, so they survive leaving the page; cleared on start. */
  draftKey?: string;
  /** The permission shown before one is picked: the agent's own default, or its full-auto mode. */
  defaultPermission?: 'agent' | 'full';
  /** Offers "Auto" first in the agent list, as the chat window's agent switcher does. */
  withAuto?: boolean;
  /** Offers 「成员」: two or more members start the conversation as a group chat, as on the new-chat page. */
  withMembers?: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const [ownAgentId, setOwnAgentId] = useState<string | undefined>(undefined);
  const agentId = chosenAgentId ?? ownAgentId;
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState('');
  // A text handed in to edit takes the place of a kept draft.
  const [request, setRequest] = usePersistentDraft(initialRequest ? undefined : draftKey, initialRequest ?? '');
  const [sending, setSending] = useState(false);
  const [mode, setMode] = useState('');
  const [auto, setAuto] = useState(false);
  // 「强力搜索」 for the conversation about to start; saved on it (`extra`) when it is created.
  const [strongSearch, setStrongSearch] = useState(false);
  // 「临时聊天」, likewise.
  const [tempChat, setTempChat] = useState(false);
  const [team, setTeam] = useState<GuidTeam>({ members: [] });
  const grouped = withMembers && team.members.length > 1;
  const [files, setFiles] = usePersistentDraft<ChatFileRef[]>(
    initialRequest ? undefined : draftKey && `${draftKey}.files`,
    []
  );

  // Pasted screenshots and dropped files are copied into the managed upload folder, as in the chat window.
  const addUploaded = useCallback((added: FileMetadata[]) => {
    setFiles((current) => [...current, ...added.map((file) => uploadFileRef(file.path))]);
  }, []);
  const { onPaste } = usePasteService({
    supportedExts: allSupportedExts,
    onFilesAdded: addUploaded,
    onTextPaste: (text: string) => {
      const field = document.activeElement as HTMLTextAreaElement | null;
      if (field?.tagName !== 'TEXTAREA') {
        setRequest((current) => current + text);
        return;
      }
      const from = field.selectionStart ?? field.value.length;
      const to = field.selectionEnd ?? from;
      setRequest(field.value.slice(0, from) + text + field.value.slice(to));
      setTimeout(() => field.setSelectionRange(from + text.length, from + text.length), 0);
    },
  });
  const { isFileDragging, dragHandlers } = useDragUpload({
    supportedExts: allSupportedExts,
    onFilesAdded: addUploaded,
  });
  const pickFiles = (): void => {
    ipcBridge.dialog.showOpen
      .invoke({ properties: ['openFile', 'multiSelections'] })
      .then((picked) => {
        if (picked?.length) setFiles((current) => [...current, ...picked.map(localFileRef)]);
      })
      .catch((error: unknown) => console.error('[AssistantStart] Failed to open the file dialog:', error));
  };

  const assistant = agents.find((row) => row.id === agentId) ?? agents[0];
  const { catalog, configured, modelInfo, thoughtLevel } = useAgentRuntimeChoice(assistant, effort);
  const backend = assistant ? assistantRuntimeKey(assistant) : '';

  const modeState = useMemo(() => buildAgentRuntimeModeState(catalog), [catalog]);
  const fullAuto = catalog?.yolo_id && modeState.options.some((row) => row.value === catalog.yolo_id);
  const shownMode =
    mode || (defaultPermission === 'full' && fullAuto ? catalog?.yolo_id : modeState.currentMode) || undefined;

  const leaderDraft = team.members.find((member) => member.selectionId === team.leaderSelectionId) ?? team.members[0];
  const leader = grouped ? (agents.find((row) => row.id === leaderDraft?.assistant.id) ?? assistant) : undefined;
  const chooseAgent = (id: string): void => {
    if (onAgentChange) onAgentChange(id);
    else setOwnAgentId(id);
    setModel(null);
    setEffort('');
    setMode('');
  };

  const start = (text: string): void => {
    if (!assistant || !text.trim()) return;
    // Sent: the kept draft is done with (what is on screen stays until the conversation opens).
    if (draftKey) {
      writeStoredDraft(draftKey, undefined);
      writeStoredDraft(`${draftKey}.files`, undefined);
    }
    if (grouped && leader) {
      // A group chat: the Leader's own defaults; every member works with its agent's settings.
      onStart({ assistant: leader, request: text.trim(), files, team });
      return;
    }
    const extra =
      strongSearch || tempChat
        ? { ...(strongSearch ? { [STRONG_SEARCH_KEY]: true } : {}), ...(tempChat ? TEMP_CHAT_START : {}) }
        : undefined;
    if (withAuto && auto) {
      // Auto picks the agent, model and effort of the first message itself; the permission is the page's default.
      onStart({ assistant, request: text.trim(), files, auto: true, extra });
      return;
    }
    onStart({
      extra,
      assistant,
      request: text.trim(),
      // What is displayed is what is used, so the conversation matches the label. Right after the app opens the
      // agent's model list may not be loaded yet: then the CLI's own setting, which the agent uses anyway.
      model: model || modelInfo?.current_model_id || configured?.model || undefined,
      thoughtLevel: thoughtLevel?.currentValue || undefined,
      mode: modeState.options.length ? shownMode : undefined,
      files,
    });
  };
  const directSend = async (): Promise<void> => {
    if (!onDirectSend || !request.trim()) return;
    setSending(true);
    try {
      if (await onDirectSend(request.trim())) setRequest('');
    } finally {
      setSending(false);
    }
  };

  if (agents.length === 0) {
    return (
      <div className={styles.aiStart} data-testid='inbox-ai-start'>
        <Empty description={t('update.inbox.noAgents')} />
      </div>
    );
  }
  return (
    <div className={styles.aiChat} data-testid='inbox-ai-start'>
      <div className={styles.aiChatHeader}>
        {!grouped && (
          <Tooltip content={t('conversation.auto.tooltip')} disabled={!(withAuto && auto)}>
            <Select
              size='small'
              className={styles.agentSelect}
              value={withAuto && auto ? AUTO_AGENT_ID : assistant?.id}
              onChange={(id: string) => {
                if (id === AUTO_AGENT_ID) {
                  setAuto(true);
                  return;
                }
                setAuto(false);
                chooseAgent(id);
              }}
              options={[
                ...(withAuto ? [{ label: t('conversation.auto.option'), value: AUTO_AGENT_ID }] : []),
                ...agents.map((row) => ({ label: row.name || agentLabel(assistantRuntimeKey(row)), value: row.id })),
              ]}
              data-testid='inbox-ai-agent'
            />
          </Tooltip>
        )}
        {!grouped && !(withAuto && auto) && (
          <span data-testid='inbox-ai-runtime'>
            <GuidModelSelector
              isGeminiMode={false}
              modelList={[]}
              current_model={undefined}
              setCurrentModel={async () => {}}
              currentAcpCachedModelInfo={modelInfo}
              selectedAcpModel={model}
              setSelectedAcpModel={setModel}
              thoughtLevelOption={thoughtLevel}
              onThoughtLevelSelect={setEffort}
            />
          </span>
        )}
        {withMembers && (
          <span className='flex flex-wrap items-center gap-6px' data-testid='assistant-start-members'>
            <Suspense fallback={null}>
              <GuidTeamMembers
                team={team}
                onTeamChange={setTeam}
                onSingleMember={(id) => {
                  setAuto(false);
                  chooseAgent(id);
                }}
              />
            </Suspense>
          </span>
        )}
        {/* Right-aligned, also when the header wraps. */}
        {headerExtra && <span className='ml-auto flex items-center gap-8px'>{headerExtra}</span>}
      </div>
      <div className={styles.aiStart}>
        <Robot theme='outline' size='28' fill='currentColor' />
        <div className='text-13px text-t-secondary text-center'>{hint}</div>
        <div className='flex flex-wrap justify-center gap-6px'>
          {quick.map((text) => (
            <Tag key={text} checkable checked={false} onCheck={() => start(text)} data-testid='inbox-ai-quick'>
              {text}
            </Tag>
          ))}
        </div>
      </div>
      <div
        className={styles.composer}
        data-dragging={isFileDragging ? 'true' : undefined}
        data-testid='assistant-start-composer'
        {...dragHandlers}
      >
        {files.length > 0 && (
          <div className='flex flex-wrap gap-6px' data-testid='assistant-start-files'>
            {files.map((file) => {
              const path = chatFileRefPath(file);
              return (
                <FilePreview
                  key={path}
                  path={path}
                  onRemove={() => setFiles((current) => current.filter((row) => chatFileRefPath(row) !== path))}
                />
              );
            })}
          </div>
        )}
        <Input.TextArea
          value={request}
          onChange={setRequest}
          onPaste={(event) => void onPaste(event)}
          autoSize={{ minRows: 2, maxRows: 6 }}
          placeholder={placeholder}
          onPressEnter={(event) => {
            if (event.shiftKey) return;
            event.preventDefault();
            start(request);
          }}
          data-testid='inbox-ai-request'
        />
        <div className='flex items-center gap-8px'>
          {isElectronDesktop() && (
            <Tooltip content={t('conversation.workspace.addFile', { defaultValue: 'Add File' })}>
              <Button
                size='small'
                shape='circle'
                type='text'
                aria-label={t('conversation.workspace.addFile', { defaultValue: 'Add File' })}
                icon={<Paperclip theme='outline' size='14' fill={iconColors.secondary} />}
                onClick={pickFiles}
                data-testid='assistant-start-attach'
              />
            </Tooltip>
          )}
          {modeState.options.length > 0 && !grouped && !(withAuto && auto) && (
            <span data-testid='assistant-start-permission'>
              <AgentModeSelector
                key={`${assistant?.id ?? ''}:${shownMode ?? ''}`}
                backend={backend}
                compact
                initialMode={shownMode}
                onModeSelect={setMode}
                dynamicModes={modeState.options}
                compactLeadingIcon={<Shield theme='outline' size='14' fill={iconColors.secondary} />}
                modeLabelFormatter={(row, rows) => permissionLabel(row, rows, t)}
              />
            </span>
          )}
          {/* 「临时聊天」 and 「强力搜索」, as in the chat window's send box (group chats have none here). */}
          {!grouped && (
            <>
              <TempChatControl on={tempChat} onChange={setTempChat} testId='assistant-start-temp-chat' />
              <StrongSearchControl
                on={strongSearch}
                onChange={setStrongSearch}
                testId='assistant-start-strong-search'
              />
            </>
          )}
          <SpeechInputButton
            onTranscript={(spoken) =>
              setRequest((current) => [current.trim(), spoken.trim()].filter(Boolean).join(' '))
            }
          />
          <span className='flex-1' />
          {onDirectSend && (
            <Tooltip content={t('update.inbox.sendTypedHint')}>
              <Button
                size='small'
                icon={<Send theme='outline' size='12' />}
                loading={sending}
                disabled={!request.trim() || starting}
                onClick={() => void directSend()}
                data-testid='inbox-send-typed'
              >
                {t('update.inbox.sendTyped')}
              </Button>
            </Tooltip>
          )}
          <Button
            type='primary'
            size='small'
            loading={starting}
            disabled={!request.trim() || sending}
            onClick={() => start(request)}
            data-testid='inbox-ai-begin'
          >
            {t('update.inbox.aiBegin')}
          </Button>
        </div>
      </div>
    </div>
  );
}
