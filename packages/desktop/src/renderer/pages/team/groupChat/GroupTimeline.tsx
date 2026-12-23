import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Spin, Tag, Typography } from '@arco-design/web-react';
import { AlarmClock, Down, Right } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { TMessage } from '@/common/chat/chatLib';
import type { TurnSetting } from '@/common/platformTypes';
import type { TeamAssistant } from '@/common/types/team/teamTypes';
import { ConversationProvider, useConversationContextSafe } from '@/renderer/hooks/context/ConversationContext';
import { MessageItem } from '@renderer/pages/conversation/Messages/MessageList';
import { parseTeamContextResetNotice } from '@renderer/pages/conversation/Messages/components/MessageText';
import { TurnSettingTag } from '@renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import AskBlockCard from '@renderer/pages/conversation/Messages/question/AskBlockCard';
import { askCardOfMessage } from '@renderer/pages/conversation/Messages/question/askCard';
import { getChatSurfaceWidthClass } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import TeamAgentIdentity from '../components/TeamAgentIdentity';
import type { GroupMember } from './groupRound';
import type { GroupItem, GroupPhase } from './timelineItems';

type Props = {
  items: GroupItem[];
  assistants: TeamAssistant[];
  /** Slot ids of members working right now. */
  workingSlotIds: string[];
  roundPhase?: 'draft' | 'review' | 'integrate';
  workspace?: string;
  /** The single-agent conversation this group continues; its history is part of `items`. */
  source?: { conversationId: string; name: string };
  colorOf: (slotId: string) => string;
  emptySlot?: React.ReactNode;
  /** Some member has older history than what is shown; scrolling to the top loads it. */
  canLoadEarlier?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => Promise<void>;
  /** The model and effort the turn a reply belongs to ran with, shown next to the agent's name. */
  settingOf?: (conversationId: string, createdAt: number) => TurnSetting | undefined;
};

const PHASE_COLOR: Record<GroupPhase, string> = { draft: 'gray', review: 'arcoblue', final: 'green' };
/** Within this distance of the bottom the timeline follows new and growing rows. */
const STICK_TO_BOTTOM_PX = 80;
const isAtBottom = (box: HTMLElement): boolean =>
  box.scrollHeight - box.scrollTop - box.clientHeight < STICK_TO_BOTTOM_PX;
/** Scrolling closer than this to the top loads older history. */
const LOAD_EARLIER_PX = 160;
/** Scroll events this soon after the reader's wheel, key or touch input are theirs; the rest are the browser's. */
const READER_SCROLL_MS = 800;

type ScheduledRunProps = { name: string; messages: TMessage[]; conversationId: string; workspace?: string };

/** One run of a scheduled task in the group chat: a single quiet line, what it wrote opens on request. */
function ScheduledRunRow({ name, messages, conversationId, workspace }: ScheduledRunProps): React.ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rowWidthClass = getChatSurfaceWidthClass();
  return (
    <div data-testid='group-scheduled'>
      <div className={`${rowWidthClass} flex items-center justify-center gap-6px px-8px m-t-14px`}>
        <AlarmClock theme='outline' size='14' fill='currentColor' className='shrink-0 leading-none text-t-secondary' />
        <Typography.Text type='secondary' className='text-12px min-w-0 truncate'>
          {t('cron.trigger.runScheduledTask', { name })}
        </Typography.Text>
        {messages.length > 0 && (
          <Button
            type='text'
            size='mini'
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            data-testid='group-scheduled-toggle'
          >
            {t(open ? 'update.workbarn.groupCollapse' : 'update.workbarn.groupExpand')}
          </Button>
        )}
      </div>
      {open && (
        <ConversationProvider value={{ conversation_id: conversationId, workspace, type: 'acp' }}>
          {messages.map((message) => (
            <MessageItem key={message.id} message={message} rowWidthClass={rowWidthClass} />
          ))}
        </ConversationProvider>
      )}
    </div>
  );
}

/** All members' conversations as one chat: who said what, in order, with group round phases labelled. */
export default function GroupTimeline({
  items,
  assistants,
  workingSlotIds,
  roundPhase,
  workspace,
  source,
  colorOf,
  emptySlot,
  canLoadEarlier,
  loadingEarlier,
  onLoadEarlier,
  settingOf,
}: Props): React.ReactElement {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** Whether the reader is at the bottom; measured on scroll, before new content changes the height. */
  const atBottom = useRef(true);
  /** Shows the "back to the latest" button while the reader is up in the history. */
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const setAtBottom = useCallback((value: boolean): void => {
    atBottom.current = value;
    setAwayFromBottom(!value);
  }, []);
  /** When the reader last scrolled by wheel, key or touch, and whether they hold the pointer (scrollbar drag). */
  const lastReaderInput = useRef(0);
  const pointerHeld = useRef(false);
  const markReaderInput = (): void => {
    lastReaderInput.current = Date.now();
  };
  const byReader = (): boolean => pointerHeld.current || Date.now() - lastReaderInput.current < READER_SCROLL_MS;
  const rowWidthClass = getChatSurfaceWidthClass();
  const assistantOf = (slotId: string): TeamAssistant | undefined => assistants.find((a) => a.slot_id === slotId);

  /** The row the reader is looking at while older history loads, and where it sat in the viewport. */
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  /** The scroll position this view set itself, so its own scroll events are not taken for the reader's. */
  const ownScrollTop = useRef<number | null>(null);
  const loadInFlight = useRef(false);
  /** Where the scroller last was, to tell the reader moving up from the view following new content down. */
  const lastScrollTop = useRef(0);
  /** Reads where the reader is. Any move up is leaving the bottom, also one smaller than the follow distance. */
  const noteReaderPosition = (box: HTMLElement): void => {
    const movedUp = box.scrollTop < lastScrollTop.current - 1;
    lastScrollTop.current = box.scrollTop;
    setAtBottom(movedUp ? box.scrollHeight - box.scrollTop - box.clientHeight <= 1 : isAtBottom(box));
  };

  /** Remembers the first row in view and where it sits, so rows added above or below do not move it. */
  const captureAnchor = useCallback((): void => {
    const box = scroller.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const rows = Array.from(box.querySelectorAll<HTMLElement>('[data-group-item]'));
    const first = rows.find((row) => row.getBoundingClientRect().bottom > top);
    anchor.current = first
      ? { id: first.dataset.groupItem ?? '', offset: first.getBoundingClientRect().top - top }
      : null;
  }, []);

  const restoreAnchor = useCallback((): boolean => {
    const box = scroller.current;
    const target = anchor.current;
    if (!box || !target) return false;
    const row = Array.from(box.querySelectorAll<HTMLElement>('[data-group-item]')).find(
      (element) => element.dataset.groupItem === target.id
    );
    if (row) {
      box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - target.offset;
      ownScrollTop.current = box.scrollTop;
    }
    return true;
  }, []);
  const followBottom = useCallback(() => {
    // While older history loads, the row being read stays put instead of jumping to the bottom.
    if (restoreAnchor()) return;
    const box = scroller.current;
    if (box && atBottom.current) {
      box.scrollTop = box.scrollHeight;
      lastScrollTop.current = box.scrollTop;
    }
  }, [restoreAnchor]);
  // A message you just sent is the newest row: show it and the reply that follows, like any chat.
  const lastItem = items.at(-1);
  // The newest row is a reply that ends with an ask block: its question card goes under it, until anything follows
  // or someone starts working. The answer is sent through the send box of this chat (the member you talk to); a
  // chat without a send box could not send it.
  const chat = useConversationContextSafe();
  const answerConversationId = chat?.hideSendBox ? undefined : chat?.conversation_id;
  const askCard = useMemo(() => (lastItem?.kind === 'reply' ? askCardOfMessage(lastItem.message) : null), [lastItem]);
  const showAskCard = Boolean(askCard && answerConversationId) && workingSlotIds.length === 0 && !roundPhase;
  const lastItemId = useRef(lastItem?.id);
  useLayoutEffect(() => {
    if (lastItem?.id === lastItemId.current) return;
    lastItemId.current = lastItem?.id;
    if (lastItem?.kind === 'user') setAtBottom(true);
  }, [lastItem, setAtBottom]);
  // New rows, a streaming reply growing, or the first history load: stay at the bottom if the reader was there.
  useLayoutEffect(followBottom, [followBottom, items, workingSlotIds.length, roundPhase]);
  useEffect(() => {
    const box = content.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    // Also fires when this tab is shown again, so the timeline comes back at the latest message.
    const observer = new ResizeObserver(followBottom);
    observer.observe(box);
    return () => observer.disconnect();
  }, [followBottom]);
  useEffect(() => {
    const release = (): void => {
      pointerHeld.current = false;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);

  const jumpToLatest = (): void => {
    const box = scroller.current;
    if (!box) return;
    setAtBottom(true);
    box.scrollTop = box.scrollHeight;
    lastScrollTop.current = box.scrollTop;
  };

  const loadEarlier = (): void => {
    const box = scroller.current;
    if (!box || !onLoadEarlier || loadInFlight.current) return;
    loadInFlight.current = true;
    // Members' older pages land at different times and anywhere in the merged order, so keep the first row in view
    // where it is, rather than shifting by the height that was added.
    captureAnchor();
    void onLoadEarlier().finally(() =>
      requestAnimationFrame(() => {
        restoreAnchor();
        anchor.current = null;
        ownScrollTop.current = null;
        loadInFlight.current = false;
        // Where the reader ended up decides whether new replies are followed from now on.
        const box = scroller.current;
        if (box) {
          lastScrollTop.current = box.scrollTop;
          setAtBottom(isAtBottom(box));
        }
      })
    );
  };

  const onScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    const box = event.currentTarget;
    if (!byReader()) {
      // Not the reader: this view or the browser moved it (showing a hidden tab resets it to the top). That must
      // neither stop following new replies nor load older history.
      if (atBottom.current && !loadInFlight.current) box.scrollTop = box.scrollHeight;
      lastScrollTop.current = box.scrollTop;
      return;
    }
    if (loadInFlight.current) {
      // The reader scrolled while older history loads: keep their new place instead of pulling them back.
      if (ownScrollTop.current === null || Math.abs(box.scrollTop - ownScrollTop.current) > 1) {
        captureAnchor();
        noteReaderPosition(box);
      }
      return;
    }
    noteReaderPosition(box);
    if (canLoadEarlier && !loadingEarlier && box.scrollTop <= LOAD_EARLIER_PX) loadEarlier();
  };

  const identity = ({ slotId, conversationId, name }: GroupMember): React.ReactNode => {
    // An earlier part of the conversation is sent to the leader's slot but was written by its own agent.
    const assistant = assistants.find((a) => a.conversation_id === conversationId) ?? assistantOf(slotId);
    return (
      <TeamAgentIdentity
        assistant_name={assistant?.assistant_name ?? name}
        assistant_backend={assistant?.assistant_backend ?? ''}
        icon={assistant?.icon}
        conversation_id={assistant?.conversation_id}
        isLeader={assistant?.role === 'leader'}
        nameClassName='text-12px font-600'
        nameStyle={{ color: colorOf(assistant?.slot_id ?? slotId) }}
      />
    );
  };

  const row = (item: GroupItem): React.ReactNode => {
    switch (item.kind) {
      case 'user':
        return (
          <div key={item.id} data-group-item={item.id} data-testid='group-user'>
            <div className={`${rowWidthClass} flex justify-end px-8px m-t-14px`}>
              <Typography.Text type='secondary' className='text-12px'>
                {t('update.workbarn.groupYouTo', { name: item.to.name })}
              </Typography.Text>
            </div>
            <MessageItem message={item.message} rowWidthClass={rowWidthClass} />
          </div>
        );
      case 'routed':
        return (
          <div
            key={item.id}
            data-group-item={item.id}
            className={`${rowWidthClass} flex items-center justify-center gap-6px px-8px m-t-14px`}
            data-testid='group-routed'
          >
            <Tag size='small' color='purple'>
              Workbarn
            </Tag>
            <Right theme='outline' size='12' fill='currentColor' />
            <Typography.Text type='secondary' className='text-12px'>
              {item.to.name}: {item.text}
            </Typography.Text>
          </div>
        );
      case 'teammate': {
        // The team's own notices (e.g. a member's context was reset) are data; show them as a sentence.
        const reset = item.fromName === 'team_system' ? parseTeamContextResetNotice(item.text) : null;
        const from = reset ? t('team.systemNotice.sender') : item.fromName;
        const body = reset
          ? t(
              reset.runtime_status === 'ready'
                ? 'team.systemNotice.contextResetSuccess'
                : 'team.systemNotice.contextResetRuntimeFailed',
              { memberName: reset.member_name }
            )
          : item.text;
        return (
          <div
            key={item.id}
            data-group-item={item.id}
            className={`${rowWidthClass} px-8px m-t-10px`}
            data-testid='group-teammate'
          >
            <Typography.Paragraph
              type='secondary'
              className='text-12px !m-0'
              ellipsis={{
                rows: 1,
                expandable: true,
                expandNodes: [t('update.workbarn.groupExpand'), t('update.workbarn.groupCollapse')],
              }}
            >
              {t('update.workbarn.groupTeammate', { from, to: item.to.name })} {body}
            </Typography.Paragraph>
          </div>
        );
      }
      case 'scheduled':
        return (
          <div key={item.id} data-group-item={item.id}>
            <ScheduledRunRow
              name={item.name}
              messages={item.messages}
              conversationId={item.to.conversationId}
              workspace={workspace}
            />
          </div>
        );
      case 'reply':
        return (
          <div key={item.id} data-group-item={item.id} data-testid='group-reply'>
            {item.message.type === 'text' && (
              <div className={`${rowWidthClass} flex items-center gap-8px px-8px m-t-14px`}>
                {identity(item.from)}
                {item.phase && (
                  <Tag size='small' color={PHASE_COLOR[item.phase]} data-testid={'group-phase-' + item.phase}>
                    {t(`update.workbarn.groupPhase_${item.phase}`)}
                  </Tag>
                )}
                {settingOf && (
                  <TurnSettingTag setting={settingOf(item.from.conversationId, item.message.created_at ?? 0)} />
                )}
              </div>
            )}
            <ConversationProvider value={{ conversation_id: item.from.conversationId, workspace, type: 'acp' }}>
              <MessageItem message={item.message} rowWidthClass={rowWidthClass} />
            </ConversationProvider>
            {showAskCard && askCard && answerConversationId && item.id === lastItem?.id && (
              <AskBlockCard
                key={`ask-${item.id}`}
                card={askCard}
                sourceConversationId={item.from.conversationId}
                conversationId={answerConversationId}
                className={`${rowWidthClass} min-w-0 px-8px m-t-10px`}
              />
            )}
          </div>
        );
      default:
        return null;
    }
  };

  return (
    // h-full: the chat surface hosts this in a fixed-size block (not a flex column), where flex-1 alone lets the
    // timeline grow to its content height; then the inner scroller never scrolls and can't follow the latest row.
    <div className='relative flex flex-col flex-1 h-full min-h-0' data-testid='group-timeline-root'>
      <div
        ref={scroller}
        className='flex-1 min-h-0 overflow-y-auto pb-16px'
        onScroll={onScroll}
        onWheel={markReaderInput}
        onTouchMove={markReaderInput}
        onKeyDown={markReaderInput}
        onPointerDown={() => {
          pointerHeld.current = true;
        }}
        data-testid='group-timeline'
      >
        <div ref={content}>
          {loadingEarlier ? (
            <div className='flex justify-center p-t-10px' data-testid='group-loading-earlier'>
              <Spin size={14} />
            </div>
          ) : (
            canLoadEarlier && (
              // Also the way in when the shown rows do not fill the screen, so there is nothing to scroll.
              <div className='flex justify-center p-t-6px'>
                <Button type='text' size='mini' onClick={loadEarlier} data-testid='group-load-earlier'>
                  {t('update.workbarn.groupLoadEarlier')}
                </Button>
              </div>
            )
          )}
          {source && (
            // The conversation's own history is part of this timeline, so this only says where it started.
            <div className={`${rowWidthClass} flex justify-center px-8px m-t-10px`} data-testid='group-source'>
              <Typography.Text type='secondary' className='text-12px'>
                {t('update.workbarn.groupContinuedInline', { name: source.name })}
              </Typography.Text>
            </div>
          )}
          {items.length === 0 && !workingSlotIds.length ? emptySlot : items.map(row)}
          {(workingSlotIds.length > 0 || roundPhase) && (
            <div
              className={`${rowWidthClass} flex flex-wrap items-center gap-12px px-8px m-t-14px`}
              data-testid='group-working'
            >
              {roundPhase && (
                <Tag size='small' color='purple'>
                  {t(`update.workbarn.groupRound_${roundPhase}`)}
                </Tag>
              )}
              {workingSlotIds.map((slotId) => (
                <span key={slotId} className='inline-flex items-center gap-6px'>
                  <Spin size={12} />
                  <Typography.Text type='secondary' className='text-12px'>
                    {t('update.workbarn.groupWorking', { name: assistantOf(slotId)?.assistant_name ?? slotId })}
                  </Typography.Text>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
      {awayFromBottom && items.length > 0 && (
        <div className='absolute bottom-20px left-50% transform -translate-x-50% z-10'>
          <Button
            shape='circle'
            icon={<Down theme='outline' size='16' />}
            title={t('messages.scrollToBottom')}
            aria-label={t('messages.scrollToBottom')}
            onClick={jumpToLatest}
            data-testid='group-jump-latest'
          />
        </div>
      )}
    </div>
  );
}
