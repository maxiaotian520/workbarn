/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { Renderer, type ActionEvent, type ParseResult } from '@openuidev/react-lang';
import { Message, Modal } from '@arco-design/web-react';
import React, { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sendThroughSendBox } from '@/renderer/pages/conversation/Messages/question/askCard';
import { openExternalUrl } from '@/renderer/utils/platform';
import { parseHttpUrl } from '@/renderer/utils/url';
import MarkdownView from '@renderer/components/Markdown';
import { OPENUI_LIBRARY } from './library';
import styles from './OpenUi.module.css';

type FieldState = { value?: unknown };

/**
 * The message a button sends: what the button says, then the values of its form and any hidden context, so the
 * agent reads the user's answer as an ordinary message.
 */
export function composeActionMessage(event: ActionEvent, formHeading: (name: string) => string): string {
  const parts = [event.humanFriendlyMessage.trim()];
  const form = event.formName ? (event.formState?.[event.formName] as Record<string, FieldState> | undefined) : null;
  if (form && typeof form === 'object') {
    const lines = Object.entries(form)
      .map(([name, field]) => {
        const value = field && typeof field === 'object' && 'value' in field ? field.value : field;
        return value === undefined || value === null || value === '' ? '' : `- ${name}: ${String(value)}`;
      })
      .filter(Boolean);
    if (lines.length) parts.push(formHeading(event.formName ?? '') + '\n' + lines.join('\n'));
  }
  const context = event.params?.context;
  if (context !== undefined && context !== null && context !== '')
    parts.push('context: ' + (typeof context === 'string' ? context : JSON.stringify(context)));
  return parts.filter(Boolean).join('\n\n');
}

type BoundaryProps = { fallback: React.ReactNode; children: React.ReactNode };

/** A component that throws shows the block's source instead of taking the message down. */
class OpenUiBoundary extends React.Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: unknown): void {
    console.warn('[OpenUI] block failed to draw:', error);
  }
  render(): React.ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

type OpenUiBlockProps = {
  /** The program inside the ```openui-lang fence. */
  code: string;
  /** False while the reply is still writing the block. */
  closed: boolean;
  /** The conversation whose send box sends a button's message. */
  conversationId?: string;
};

/**
 * One ```openui-lang block of a reply, drawn with Workbarn's component library. A button's @ToAssistant sends a
 * message through the conversation's send box (so memory, Auto and the task follow-up see a normal answer);
 * @OpenUrl opens an http(s) page after the user confirms it. Nothing else can happen from a block.
 */
const OpenUiBlock: React.FC<OpenUiBlockProps> = ({ code, closed, conversationId }) => {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const [drawable, setDrawable] = useState(true);

  const handleAction = useCallback(
    (event: ActionEvent) => {
      if (event.type === 'open_url') {
        const url = parseHttpUrl(String(event.params?.url ?? ''));
        if (!url) {
          Message.warning(t('messages.openUi.badLink'));
          return;
        }
        Modal.confirm({
          title: t('messages.openUi.openLinkTitle'),
          content: url,
          okText: t('messages.openUi.openLinkOk'),
          onOk: () => openExternalUrl(url).catch(() => Message.error(t('messages.openLinkFailed'))),
        });
        return;
      }
      if (event.type !== 'continue_conversation') return;
      if (!conversationId) {
        Message.warning(t('messages.openUi.sendUnavailable'));
        return;
      }
      const input = composeActionMessage(event, (name) => t('messages.openUi.formValues', { name }));
      if (!input) return;
      void sendThroughSendBox(conversationId, input, rowRef.current).then((outcome) => {
        // A refused send was already explained by the send box (the agent is busy, a group round is running…).
        if (outcome === 'unavailable') Message.warning(t('messages.openUi.sendUnavailable'));
      });
    },
    [conversationId, t]
  );

  const handleParse = useCallback(
    (result: ParseResult | null) => {
      // A finished block that yields nothing to draw is shown as its source, so the reply never loses content.
      if (closed) setDrawable(Boolean(result?.root));
    },
    [closed]
  );

  const source = <MarkdownView>{'```text\n' + code + '\n```'}</MarkdownView>;
  if (closed && !drawable) {
    return (
      <div className={styles.block}>
        <div className={styles.fallback}>{t('messages.openUi.drawFailed')}</div>
        {source}
      </div>
    );
  }
  return (
    <div ref={rowRef} className={styles.block} data-testid='openui-block'>
      <OpenUiBoundary fallback={source}>
        <Renderer
          response={code}
          library={OPENUI_LIBRARY}
          isStreaming={!closed}
          onAction={handleAction}
          onParseResult={handleParse}
          publishObservability={false}
        />
      </OpenUiBoundary>
    </div>
  );
};

export default OpenUiBlock;
