import type { BadgeProps } from '@arco-design/web-react';
import { Badge, Button, Message, Spin, Tooltip } from '@arco-design/web-react';
import { IconDown, IconRight } from '@arco-design/web-react/icon';
import { Checklist, Download, Right } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import { getAcpImageFileName } from '@/common/chat/acpToolCallOutput';
import type { IMessageThinking } from '@/common/chat/chatLib';
import type { TurnSetting } from '@/common/platformTypes';
import type { NormalizedToolCall, NormalizedToolStatus, ToolMessage } from '@/common/chat/normalizeToolCall';
import { normalizeToolMessages, hasRunningToolMessages } from '@/common/chat/normalizeToolCall';
import LocalImageView from '@/renderer/components/media/LocalImageView';
import { downloadFileFromPath } from '@/renderer/utils/file/download';
import MessageThinking from './MessageThinking';
import { autoMismatch, formatSetting, thinkingBrief } from '../acp/turnSettings';
import './MessageToolGroupSummary.css';

const statusToBadge = (status: NormalizedToolStatus): BadgeProps['status'] => {
  switch (status) {
    case 'completed':
      return 'success';
    case 'error':
      return 'error';
    case 'running':
      return 'processing';
    case 'canceled':
      return 'default';
    case 'pending':
    default:
      return 'default';
  }
};

/** One step row: status dot, name and description; click to see its input and output. */
export const ToolItemDetail: React.FC<{ item: NormalizedToolCall }> = ({ item }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [fullItem, setFullItem] = useState<NormalizedToolCall | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const displayItem = fullItem ?? item;
  const hasDetail = displayItem.input || displayItem.output || item.truncated || item.imagePath;
  const [messageApi, messageContext] = Message.useMessage();
  const handleDownloadImage = useCallback(
    async (path: string) => {
      try {
        await downloadFileFromPath(path, getAcpImageFileName(path));
        messageApi.success(t('acp.image.download_success'));
      } catch (error) {
        console.error('[MessageToolGroupSummary] Failed to download image:', error);
        messageApi.error(t('acp.image.download_error'));
      }
    },
    [messageApi, t]
  );

  const loadFullItem = async () => {
    if (!item.truncated || fullItem || loadingFull || !item.conversationId || !item.messageId) return;
    setLoadingFull(true);
    setLoadError(false);
    try {
      const message = await ipcBridge.database.getConversationMessage.invoke({
        conversation_id: item.conversationId,
        message_id: item.messageId,
      });
      const next = normalizeToolMessages([message as ToolMessage]).find((candidate) => candidate.key === item.key);
      if (next) setFullItem(next);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingFull(false);
    }
  };

  const toggleExpanded = () => {
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (nextExpanded) void loadFullItem();
  };

  return (
    <div className='flex flex-col'>
      {messageContext}
      <div className='flex flex-row color-#86909C gap-12px items-center'>
        <Badge status={statusToBadge(item.status)} className={item.status === 'running' ? 'badge-breathing' : ''} />
        <span
          className={
            'flex-1 min-w-0' +
            (expanded ? ' break-all' : ' truncate') +
            (hasDetail ? ' cursor-pointer hover:color-#4E5969' : '')
          }
          onClick={hasDetail ? toggleExpanded : undefined}
        >
          <span className='font-medium text-13px'>{displayItem.name}</span>
          {displayItem.description && displayItem.description !== displayItem.name && (
            <span className='m-l-4px opacity-80 text-13px'>{displayItem.description}</span>
          )}
        </span>
        {hasDetail && (
          <span className='flex-shrink-0 cursor-pointer hover:color-#4E5969 transition-colors' onClick={toggleExpanded}>
            {expanded ? <IconDown style={{ fontSize: 12 }} /> : <IconRight style={{ fontSize: 12 }} />}
          </span>
        )}
      </div>
      {expanded && hasDetail && (
        <div className='tool-detail-panel m-l-20px m-t-4px'>
          {loadingFull && <div className='tool-detail-label'>Loading...</div>}
          {loadError && <div className='tool-detail-label'>Failed to load full output</div>}
          {displayItem.input && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>Input</div>
              <pre className='tool-detail-content'>{displayItem.input}</pre>
            </div>
          )}
          {displayItem.output && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>Output</div>
              <pre className='tool-detail-content'>{displayItem.output}</pre>
            </div>
          )}
        </div>
      )}
      {item.imagePath && (
        <div className='group relative m-l-20px m-t-8px overflow-hidden rounded border bg-1 p-2 max-w-280px'>
          <LocalImageView
            src={item.imagePath}
            alt={getAcpImageFileName(item.imagePath)}
            className='max-w-full max-h-320px object-contain rounded'
          />
          <Tooltip content={t('acp.image.download')}>
            <Button
              aria-label={t('acp.image.download_aria')}
              className='!absolute end-10px top-10px !h-28px !w-28px !p-0 opacity-0 shadow-sm transition-opacity group-hover:opacity-90 focus:opacity-100'
              type='secondary'
              size='mini'
              shape='circle'
              icon={<Download theme='outline' size='14' />}
              onClick={() => void handleDownloadImage(item.imagePath)}
            />
          </Tooltip>
        </div>
      )}
    </div>
  );
};

/**
 * The model and effort a row ran with, as a small tag after its text. `fallback` stands in when the run named none
 * (a sub-agent started without a model: it runs on its parent's). Warns when Auto chose something else.
 */
export const TurnSettingTag: React.FC<{
  setting?: TurnSetting;
  /** Shown instead of the recorded settings (a sub-agent's own model and effort). */
  text?: string;
  /** Extra line for the tooltip. */
  note?: string;
}> = ({ setting, text, note }) => {
  const { t } = useTranslation();
  const value = text || (setting ? formatSetting(setting) : '');
  if (!value) return null;
  const mismatch = !text && setting ? autoMismatch(setting) : undefined;
  const auto = !text && setting?.auto;
  const shown = [
    auto ? 'Auto' : '',
    value,
    mismatch ? t('conversation.turnSetting.autoChose', { value: mismatch }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const tooltip = [
    t('conversation.turnSetting.tooltip', { value }),
    !text && setting?.source === 'stored' ? t('conversation.turnSetting.stored') : '',
    auto && setting?.auto?.reason ? t('conversation.turnSetting.autoReason', { reason: setting.auto.reason }) : '',
    mismatch ? t('conversation.turnSetting.mismatch', { value: mismatch }) : '',
    note ?? '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <span
      className={`tool-group-summary__setting${mismatch ? ' tool-group-summary__setting--warning' : ''}`}
      data-testid='turn-setting-tag'
      title={tooltip}
    >
      {shown}
    </span>
  );
};

export type ActivityMessage = ToolMessage | IMessageThinking;

type ActivityEntry =
  | { kind: 'thinking'; key: string; order: number; message: IMessageThinking }
  | { kind: 'tool'; key: string; order: number; item: NormalizedToolCall };

const isThinkingMessage = (message: ActivityMessage): message is IMessageThinking => message.type === 'thinking';

export const formatSeconds = (totalSeconds: number, secondUnit: string, minuteUnit: string): string => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}${secondUnit}`;
  return `${Math.floor(seconds / 60)}${minuteUnit} ${seconds % 60}${secondUnit}`;
};

const getThinkingDurationMs = (message: IMessageThinking): number =>
  message.content.duration ?? (message.content as { duration_ms?: number }).duration_ms ?? 0;

/**
 * One compact line for a run of thinking + tool steps (Claude Code style):
 * while working it shows only the latest step, each new step replacing the
 * previous one; when finished it shows a short summary. Details expand on click.
 */
const MessageToolGroupSummary: React.FC<{ messages: ActivityMessage[]; setting?: TurnSetting }> = ({
  messages,
  setting,
}) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  const toolMessages = useMemo(
    () => messages.filter((message): message is ToolMessage => !isThinkingMessage(message)),
    [messages]
  );
  const tools = useMemo(() => normalizeToolMessages(toolMessages), [toolMessages]);
  const entries = useMemo<ActivityEntry[]>(() => {
    const orderById = new Map(messages.map((message, index) => [message.id, index]));
    const thinkingEntries: ActivityEntry[] = messages.flatMap((message, index) =>
      isThinkingMessage(message) ? [{ kind: 'thinking' as const, key: message.id, order: index, message }] : []
    );
    const toolEntries: ActivityEntry[] = tools.map((item) => ({
      kind: 'tool' as const,
      key: item.key,
      order: (item.messageId ? orderById.get(item.messageId) : undefined) ?? messages.length,
      item,
    }));
    return [...thinkingEntries, ...toolEntries].toSorted((a, b) => a.order - b.order);
  }, [messages, tools]);

  const isThinking = messages.some((message) => isThinkingMessage(message) && message.content.status !== 'done');
  const hasRunning = isThinking || hasRunningToolMessages(toolMessages);
  const startedAt = messages[0]?.created_at ?? Date.now();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    if (!hasRunning) return;
    const tick = () => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [hasRunning, startedAt]);

  const secondUnit = t('common.unit.second_short', { defaultValue: 's' });
  const minuteUnit = t('common.unit.minute_short', { defaultValue: 'm' });

  const label = useMemo(() => {
    if (hasRunning) {
      const latest = entries.at(-1);
      const latestText =
        latest?.kind === 'thinking'
          ? thinkingBrief(latest.message) || t('conversation.thinking.label', { defaultValue: 'Thinking...' })
          : latest?.kind === 'tool'
            ? [latest.item.name, latest.item.description !== latest.item.name ? latest.item.description : '']
                .filter(Boolean)
                .join(' ')
            : t('conversation.activity.working', { defaultValue: 'Working' });
      return `${latestText} · ${formatSeconds(elapsedSeconds, secondUnit, minuteUnit)}`;
    }
    const thinkingMs = messages.reduce(
      (total, message) => (isThinkingMessage(message) ? total + getThinkingDurationMs(message) : total),
      0
    );
    const hasThinking = messages.some(isThinkingMessage);
    // What the run was about: the newest thinking step's subject or first line.
    const lastThinking = messages.findLast(isThinkingMessage);
    const brief = lastThinking ? thinkingBrief(lastThinking) : '';
    return [
      hasThinking
        ? t('conversation.activity.thoughtFor', {
            duration: formatSeconds(thinkingMs / 1000, secondUnit, minuteUnit),
            defaultValue: 'Thought for {{duration}}',
          })
        : '',
      tools.length > 0 ? t('conversation.activity.steps', { num: tools.length, defaultValue: '{{num}} steps' }) : '',
      brief,
    ]
      .filter(Boolean)
      .join(' · ');
  }, [elapsedSeconds, entries, hasRunning, messages, minuteUnit, secondUnit, t, tools.length]);

  return (
    <div className='tool-group-summary'>
      <div
        className='tool-group-summary__header'
        data-testid='activity-summary-header'
        title={label}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className='tool-group-summary__icon'>
          {hasRunning ? <Spin size={12} /> : <Checklist theme='outline' size='14' />}
        </span>
        <span className='tool-group-summary__label'>{label}</span>
        <TurnSettingTag setting={setting} />
        <span className={`tool-group-summary__arrow${expanded ? ' tool-group-summary__arrow--open' : ''}`}>
          <Right theme='outline' size='12' />
        </span>
      </div>
      {expanded && (
        <div className='tool-group-summary__body'>
          {entries.map((entry) =>
            entry.kind === 'thinking' ? (
              <MessageThinking key={entry.key} message={entry.message} />
            ) : (
              <ToolItemDetail key={entry.key} item={entry.item} />
            )
          )}
        </div>
      )}
    </div>
  );
};

export default React.memo(MessageToolGroupSummary);
