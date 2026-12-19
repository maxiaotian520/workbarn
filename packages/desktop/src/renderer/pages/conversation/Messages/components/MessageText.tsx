/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IMessageText } from '@/common/chat/chatLib';
import { stripWorkbarnContext, stripTaskMarker } from '@/common/platformTypes';
import { parseFileMarker, resolveMessageFilePath } from './fileMarker';
import SessionMentionAction from './SessionMentionAction';
import { parseSessionMessageBlock, parseSessionsBlock } from './sessionMarkers';
import { useConversationContextSafe } from '@/renderer/hooks/context/ConversationContext';
import { useLayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { useLocalFilePreview } from '@/renderer/pages/conversation/Preview/hooks/useLocalFilePreview';
import { LocalFileLinkModeContext } from '@/renderer/components/Markdown/LocalFileLink';
import { iconColors } from '@/renderer/styles/colors';
import { Alert, Button, Input, Message, Tooltip } from '@arco-design/web-react';
import { Copy, Edit } from '@icon-park/react';
import classNames from 'classnames';
import React, { useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { copyText } from '@/renderer/utils/ui/clipboard';
import CollapsibleContent from '@renderer/components/chat/CollapsibleContent';
import FilePreview from '@renderer/components/media/FilePreview';
import HorizontalFileList from '@renderer/components/media/HorizontalFileList';
import MarkdownView from '@renderer/components/Markdown';
import OpenUiBlock from '@renderer/components/Markdown/OpenUi';
import { splitOpenUi } from '@renderer/components/Markdown/OpenUi/splitOpenUi';
import { stripThinkTags, hasThinkTags } from '@renderer/utils/chat/thinkTagFilter';
import { buildTurnClipboardText } from '@renderer/utils/chat/turnCopy';
import { stripSkillSuggest, hasSkillSuggest } from '@renderer/utils/chat/skillSuggestParser';
import { isForkEnabled } from '@/common/chat/forkConversation';
import { useForkConversation } from '@/renderer/hooks/chat/useForkConversation';
import ForkBranchIcon from '@renderer/components/base/ForkBranchIcon';
import { useEditResend } from '@/renderer/hooks/editResend/useEditResend';
import { useThreadRerun } from '@/renderer/components/agentThread/ThreadRerunContext';
import { useGroupEdit } from '@/renderer/hooks/editResend/GroupEditContext';
import { parseError } from '@/common/utils';

/**
 * Format a timestamp for message display.
 * Today: "HH:mm", older: "MM-DD HH:mm".
 */
export const formatMessageTime = (timestamp: number): string => {
  const date = new Date(timestamp);
  const now = new Date();
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const time = `${hours}:${minutes}`;

  if (
    date.getFullYear() !== now.getFullYear() ||
    date.getMonth() !== now.getMonth() ||
    date.getDate() !== now.getDate()
  ) {
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${month}-${day} ${time}`;
  }
  return time;
};
import MessageCronBadge from './MessageCronBadge';
import { resolveAgentLogo, useAgentLogos } from '@/renderer/utils/model/agentLogo';
import TeammateMessageAvatar from './TeammateMessageAvatar';
import { useTeammateColor } from '@/renderer/pages/team/identity/TeamIdentityContext';

const CODE_STYLE = { marginTop: 4, marginBlock: 4 };

type TeamContextResetNotice = {
  kind: 'context_reset';
  member_name: string;
  runtime_status: 'ready' | 'failed';
};

export const parseTeamContextResetNotice = (content: string): TeamContextResetNotice | null => {
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    if (
      value.kind === 'context_reset' &&
      typeof value.member_name === 'string' &&
      (value.runtime_status === 'ready' || value.runtime_status === 'failed')
    ) {
      return value as TeamContextResetNotice;
    }
  } catch {
    // Ordinary teammate/system text is not a semantic notice.
  }
  return null;
};

const useFormatContent = (content: string) => {
  return useMemo(() => {
    try {
      const json = JSON.parse(content);
      const isJson = typeof json === 'object';
      return {
        json: isJson,
        data: isJson ? json : content,
      };
    } catch {
      return { data: content };
    }
  }, [content]);
};

const MessageText: React.FC<{
  message: IMessageText;
  showCopyRow?: boolean;
  isLastMessage?: boolean;
  hasForkAnchor?: boolean;
  /** The newest user message: editing re-runs it in place; older ones re-run in a new conversation. */
  isLatestUserMessage?: boolean;
  /** All text segments of this message's turn, in order — the copy button
   * copies the whole reply, not just the segment it happens to sit on. */
  turnTexts?: string[];
}> = ({
  message,
  showCopyRow = true,
  isLastMessage = false,
  hasForkAnchor = false,
  isLatestUserMessage = false,
  turnTexts,
}) => {
  const logos = useAgentLogos();
  // Filter think tags from content before rendering
  // 在渲染前过滤 think 标签
  const contentToRender = useMemo(() => {
    let content = message.content.content;
    if (typeof content === 'string') {
      if (hasThinkTags(content)) {
        content = stripThinkTags(content);
      }
      // Strip any inline [SKILL_SUGGEST] blocks (now handled via separate skill_suggest message type)
      if (hasSkillSuggest(content)) {
        content = stripSkillSuggest(content);
      }
      // Workbarn's hidden parts: the context block of a sent message, and the task status line and ask block of
      // a reply (the ask block is shown as a question card under the reply instead, see question/AskBlockCard).
      if (message.position === 'right') content = stripWorkbarnContext(content);
      return stripTaskMarker(content);
    }
    return content;
  }, [message.content.content, message.position]);

  const { t } = useTranslation();
  const [showCopyAlert, setShowCopyAlert] = useState(false);
  const isUserMessage = message.position === 'right';
  // Delivered-but-not-yet-consumed marker for messages sent mid-turn to a
  // supporting backend (claude/codex). The message already reached the
  // server (it's rendered); this only answers "has the agent picked it up
  // yet" — an IM delivered/read style badge, never a ghost/dashed bubble.
  const isPendingDelivery = isUserMessage && message.status === 'pending';
  const isTeammateMessage = message.position === 'left' && message.content.teammateMessage === true;
  const senderName = message.content.senderName;
  const senderAgentType = message.content.senderAgentType;
  const senderConversationId = message.content.senderConversationId;
  const { text, files } = useMemo(
    () => parseFileMarker(contentToRender, isUserMessage),
    [contentToRender, isUserMessage]
  );
  // Cross-session markers. Both live on USER messages: the sender-side
  // `[[WORKBARN_SESSIONS]]` block is appended to the user's own message, and a
  // delivery is persisted as a user message too. Not parsing them would show
  // raw marker text in a bubble.
  const { text: textWithoutMentions, sessions: mentionedSessions } = useMemo(
    () => (isUserMessage ? parseSessionsBlock(text) : { text, sessions: [] }),
    [isUserMessage, text]
  );
  const { text: visibleText, source: deliverySource } = useMemo(
    () => (isUserMessage ? parseSessionMessageBlock(textWithoutMentions) : { text: textWithoutMentions, source: null }),
    [isUserMessage, textWithoutMentions]
  );
  const contextResetNotice = useMemo(
    () => (isTeammateMessage && senderName === 'team_system' ? parseTeamContextResetNotice(text) : null),
    [isTeammateMessage, senderName, text]
  );
  const renderedText = contextResetNotice
    ? t(
        contextResetNotice.runtime_status === 'ready'
          ? 'team.systemNotice.contextResetSuccess'
          : 'team.systemNotice.contextResetRuntimeFailed',
        { memberName: contextResetNotice.member_name }
      )
    : visibleText;
  const { data, json } = useFormatContent(renderedText);
  const shouldRenderPlainText = isUserMessage || Boolean(contextResetNotice);
  // A reply's ```openui-lang blocks are drawn as components between its Markdown parts (outside the Markdown's
  // shadow root, so the Arco styles apply).
  const segments = useMemo(
    () => (!shouldRenderPlainText && !json && typeof data === 'string' ? splitOpenUi(data) : null),
    [data, json, shouldRenderPlainText]
  );
  const conversationContext = useConversationContextSafe();
  const forkConversation = useForkConversation(conversationContext?.conversation_id);
  const editResend = useEditResend(conversationContext?.conversation_id);
  // An earlier message is re-run in place where the conversation is shown as a thread (see useEditResend).
  const inPlaceRerun = Boolean(useThreadRerun());
  // In a group chat every edit re-runs in place, the latest message included (see useEditResend).
  const inGroupChat = Boolean(useGroupEdit());
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [resending, setResending] = useState(false);
  const layout = useLayoutContext();
  const isMobile = layout?.isMobile ?? false;
  const handleLocalFileLink = useLocalFilePreview(conversationContext?.workspace);
  const localFileLinkMode = useContext(LocalFileLinkModeContext);
  const openAttachment = localFileLinkMode === 'preview' ? handleLocalFileLink : undefined;
  const resolvedFiles = useMemo(
    () => files.map((file_path) => resolveMessageFilePath(file_path, conversationContext?.workspace)),
    [conversationContext?.workspace, files]
  );

  // 过滤空内容，避免渲染空DOM
  if (!message.content.content || (typeof message.content.content === 'string' && !message.content.content.trim())) {
    return null;
  }

  const handleCopy = () => {
    const baseText = shouldRenderPlainText ? renderedText : json ? JSON.stringify(data, null, 2) : renderedText;
    const fileList = files.length ? `Files:\n${files.map((path) => `- ${path}`).join('\n')}\n\n` : '';
    // An AI turn split by tool calls / thinking stores several text messages;
    // the row sits on the last one but must copy the whole reply.
    const textToCopy = turnTexts?.length ? buildTurnClipboardText(turnTexts) : fileList + baseText;
    copyText(textToCopy)
      .then(() => {
        setShowCopyAlert(true);
        setTimeout(() => setShowCopyAlert(false), 2000);
      })
      .catch(() => {
        Message.error(t('common.copyFailed'));
      });
  };

  const copyButton = (
    <Tooltip content={t('common.copy', { defaultValue: 'Copy' })}>
      <div
        className='p-4px rd-4px cursor-pointer hover:bg-3 transition-colors opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto'
        onClick={handleCopy}
        style={{ lineHeight: 0 }}
      >
        <Copy theme='outline' size='16' fill={iconColors.secondary} />
      </div>
    </Tooltip>
  );

  // Fork entry point: only when the agent declares the capability, and only on
  // messages the backend can actually fork at (any message for at_turn/codex,
  // the last message otherwise) — see `isForkEnabled`.
  const showForkButton = isForkEnabled(conversationContext?.forkCapability, {
    isLastMessage,
    hasTurnAnchor: hasForkAnchor,
  });
  const forkButton = showForkButton ? (
    <Tooltip content={t('messages.fork.action')}>
      <div
        className='p-4px rd-4px cursor-pointer hover:bg-3 transition-colors opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto'
        onClick={() => void forkConversation(message.msg_id ?? message.id)}
        style={{ lineHeight: 0 }}
        data-testid='message-fork-button'
      >
        <ForkBranchIcon size={16} fill={iconColors.secondary} />
      </div>
    </Tooltip>
  ) : null;

  // Edit and re-run: own prompts in Claude/Codex (ACP) conversations, not forwarded deliveries.
  const canEdit = isUserMessage && !deliverySource && conversationContext?.type === 'acp';
  const startEditing = () => {
    setDraft(renderedText);
    setEditing(true);
  };
  const submitEdit = async () => {
    const next = draft.trim();
    if (!next || resending) return;
    setResending(true);
    try {
      await editResend({ message, text: next, files: resolvedFiles, isLatest: isLatestUserMessage });
      setEditing(false);
    } catch (error) {
      Message.error(t('messages.edit.failed', { reason: parseError(error) || t('common.unknownError') }));
    } finally {
      setResending(false);
    }
  };
  const editButton = canEdit ? (
    <Tooltip content={t('messages.edit.action')}>
      <div
        className='p-4px rd-4px cursor-pointer hover:bg-3 transition-colors opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto'
        onClick={startEditing}
        style={{ lineHeight: 0 }}
        data-testid='message-edit-button'
      >
        <Edit theme='outline' size='16' fill={iconColors.secondary} />
      </div>
    </Tooltip>
  ) : null;

  const cronMeta = message.content.cronMeta;
  const displaySenderName = senderName === 'team_system' ? t('team.systemNotice.sender') : senderName;
  const fallbackBackendLogo = senderAgentType ? resolveAgentLogo(logos, { backend: senderAgentType }) : null;
  // 团队 teammate 消息：按发送者会话取身份色，做气泡左色条 + 彩色发送者名；非团队场景为 undefined。
  const teammateColor = useTeammateColor(isTeammateMessage ? senderConversationId : undefined);

  return (
    <>
      <div className={classNames('min-w-0 flex flex-col group', isUserMessage ? 'items-end' : 'items-start')}>
        {cronMeta && <MessageCronBadge meta={cronMeta} />}
        {isTeammateMessage && displaySenderName && (
          <div className='flex items-center gap-6px mb-4px'>
            <TeammateMessageAvatar
              senderName={displaySenderName}
              senderConversationId={senderConversationId}
              backendLogo={fallbackBackendLogo}
            />
            <span
              className='text-12px'
              style={teammateColor ? { color: teammateColor } : { color: 'var(--text-secondary)' }}
            >
              {displaySenderName}
            </span>
          </div>
        )}
        {deliverySource && (
          <div
            className={classNames('mb-4px flex items-center gap-4px text-12px text-t-secondary', {
              'self-end': isUserMessage,
            })}
          >
            <SessionMentionAction
              id={deliverySource.fromId}
              name={deliverySource.fromName || deliverySource.fromId}
              label={t('conversation.crossSession.fromBadge', {
                name: deliverySource.fromName || deliverySource.fromId,
                defaultValue: 'From conversation {{name}}',
              })}
            />
            {deliverySource.workspace && deliverySource.workspace !== 'same' && (
              <span
                className='px-4px rounded-4px'
                style={{ background: 'var(--color-fill-2)' }}
                title={deliverySource.workspace}
              >
                {t('conversation.crossSession.otherWorkspace', { defaultValue: 'different workspace' })}
              </span>
            )}
          </div>
        )}
        {mentionedSessions.length > 0 && (
          <div className={classNames('mb-4px flex flex-wrap gap-4px', { 'self-end': isUserMessage })}>
            {mentionedSessions.map((session) => (
              <SessionMentionAction
                key={session.id}
                id={session.id}
                name={session.name}
                label={`@@${session.name}`}
                title={session.workspace}
                chip
              />
            ))}
          </div>
        )}
        {files.length > 0 && (
          <div className={classNames('mt-6px min-w-0 max-w-full', { 'self-end': isUserMessage })}>
            {resolvedFiles.length === 1 ? (
              <div className='flex items-center'>
                <FilePreview path={resolvedFiles[0]} onRemove={() => undefined} onOpen={openAttachment} readonly />
              </div>
            ) : (
              <HorizontalFileList>
                {resolvedFiles.map((path) => (
                  <FilePreview key={path} path={path} onRemove={() => undefined} onOpen={openAttachment} readonly />
                ))}
              </HorizontalFileList>
            )}
          </div>
        )}
        {editing ? (
          <div className='flex flex-col gap-6px w-full min-w-280px' data-testid='message-edit-panel'>
            <Input.TextArea
              autoFocus
              value={draft}
              onChange={setDraft}
              autoSize={{ minRows: 2, maxRows: 14 }}
              data-testid='message-edit-input'
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void submitEdit();
                } else if (event.key === 'Escape') {
                  setEditing(false);
                }
              }}
            />
            <span className='text-12px text-t-secondary'>
              {t(
                inGroupChat
                  ? 'messages.edit.hintGroup'
                  : isLatestUserMessage
                    ? 'messages.edit.hintLatest'
                    : inPlaceRerun
                      ? 'messages.edit.hintEarlierInPlace'
                      : 'messages.edit.hintEarlier'
              )}
            </span>
            <div className='flex justify-end gap-8px'>
              <Button size='small' onClick={() => setEditing(false)} disabled={resending}>
                {t('messages.edit.cancel')}
              </Button>
              <Button
                size='small'
                type='primary'
                loading={resending}
                disabled={!draft.trim()}
                onClick={() => void submitEdit()}
                data-testid='message-edit-submit'
              >
                {t('messages.edit.confirm')}
              </Button>
            </div>
          </div>
        ) : (
          <div
            className={classNames('min-w-0 [&>p:first-child]:mt-0px [&>p:last-child]:mb-0px', {
              'bg-aou-2 p-6px md:p-8px': isUserMessage || cronMeta,
              'bg-3 p-6px md:p-8px': isTeammateMessage,
              'w-full': !(isUserMessage || cronMeta || isTeammateMessage),
            })}
            style={{
              ...(isUserMessage || cronMeta
                ? { borderRadius: '8px 0 8px 8px', color: 'var(--text-primary)' }
                : isTeammateMessage
                  ? {
                      borderRadius: '0 8px 8px 8px',
                      ...(teammateColor ? { borderLeft: `3px solid ${teammateColor}` } : {}),
                    }
                  : undefined),
            }}
          >
            {/* JSON 内容使用折叠组件 Use CollapsibleContent for JSON content */}
            {shouldRenderPlainText ? (
              <div className='whitespace-pre-wrap [overflow-wrap:anywhere]' data-testid='message-text-content'>
                {renderedText}
              </div>
            ) : json ? (
              <CollapsibleContent maxHeight={200} defaultCollapsed={true}>
                <div data-testid='message-text-content'>
                  <MarkdownView
                    codeStyle={CODE_STYLE}
                    onLocalFileLink={handleLocalFileLink}
                  >{`\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``}</MarkdownView>
                </div>
              </CollapsibleContent>
            ) : (
              <div data-testid='message-text-content'>
                {(segments ?? [{ kind: 'markdown' as const, text: data as string }]).map((segment, index) =>
                  segment.kind === 'openui' ? (
                    <OpenUiBlock
                      key={index}
                      code={segment.code}
                      closed={segment.closed}
                      conversationId={conversationContext?.conversation_id}
                    />
                  ) : (
                    <MarkdownView
                      key={index}
                      codeStyle={CODE_STYLE}
                      onLocalFileLink={handleLocalFileLink}
                      localFileBaseDir={conversationContext?.workspace}
                    >
                      {segment.text}
                    </MarkdownView>
                  )
                )}
              </div>
            )}
          </div>
        )}
        {isPendingDelivery && (
          <div className='text-12px text-t-secondary mt-4px select-none' data-testid='message-status-badge'>
            {t('messages.delivery.pending', { defaultValue: 'Unread' })}
          </div>
        )}
        {/* Hover-revealed copy + timestamp row. Mobile has no hover affordance,
            so we drop the row entirely — system-level long-press still copies.
            For AI replies split across several text messages, only the last text
            of the turn shows this row (showCopyRow); user messages always do. */}
        {!isMobile && showCopyRow && !editing && (
          <div
            className={classNames('h-32px flex items-center mt-4px gap-8px', {
              'flex-row-reverse': isUserMessage,
            })}
          >
            {copyButton}
            {editButton}
            {forkButton}
            {message.created_at && (
              <span className='text-12px text-t-secondary opacity-0 group-hover:opacity-100 transition-opacity select-none'>
                {formatMessageTime(message.created_at)}
              </span>
            )}
          </div>
        )}
      </div>
      {showCopyAlert && (
        <Alert
          type='success'
          content={t('messages.copySuccess')}
          showIcon
          className='fixed top-20px left-50% transform -translate-x-50% z-9999 w-max max-w-[80%]'
          style={{ boxShadow: '0px 2px 12px rgba(0,0,0,0.12)' }}
          closable={false}
        />
      )}
    </>
  );
};

export default MessageText;
