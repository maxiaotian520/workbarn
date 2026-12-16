import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Robot } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { deskAssistant } from '@/common/adapter/ipcBridge';
import type { DeskOpenTarget, InboxReminder } from '@/common/platformTypes';
import DeskPanel, { type DeskTab } from './DeskPanel';
import PanelResizer, { type PanelSize } from './panels/PanelResizer';
import { deskWindowRequest, openDeskTarget, type DeskAnchor } from './deskApi';
import { badgeText } from './deskFormat';
import { useDeskActions } from './hooks/useDeskActions';
import { useDeskApps } from './hooks/useDeskApps';
import { useDeskCommands } from './hooks/useDeskCommands';
import { useDeskCompose } from './hooks/useDeskCompose';
import { useDeskCron } from './hooks/useDeskCron';
import { useDeskState } from './hooks/useDeskState';
import { useDeskUsage } from './hooks/useDeskUsage';
import styles from './DeskAssistant.module.css';

/** The pointer rests on the ball this long before the panel opens by itself. */
export const HOVER_OPEN_MS = 250;
/** The pointer is away this long before a panel opened by hovering closes. */
export const LEAVE_CLOSE_MS = 600;
/** While an input has the keyboard or an instruction is on its way, closing is tried again this often. */
const LEAVE_RETRY_MS = 1000;
/** A second click within this time makes a double-click (which opens the main window) instead of a click. */
export const CLICK_DELAY_MS = 250;
/** How long the panel takes to fade out before its window shrinks (see `.panelClosing` in the styles). */
export const CLOSE_ANIMATION_MS = 120;
/** The pointer travels this far before a press on the ball becomes a drag. */
const DRAG_THRESHOLD = 4;
/** The ring around the ball breathes twice when reminders are due (see `.attention` in the styles), then rests. */
const ATTENTION_MS = 2600;
/** "5 min" is brought up to date this often while the panel is open. */
const CLOCK_MS = 30_000;
/** The panel's height before its content asks for more, and the most it may ask for (interface pixels). */
const PANEL_HEIGHT = 480;
const PANEL_MAX_HEIGHT = 600;

type Mode = 'collapsed' | 'expanding' | 'expanded' | 'collapsing';

const typing = (): boolean => {
  const tag = document.activeElement?.tagName;
  return document.hasFocus() && (tag === 'INPUT' || tag === 'TEXTAREA');
};

/** People who asked their system for less motion get the panel without its fade. */
const reducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * All the desk assistant's window shows: the ball (always), and around it the panel while it is open. The window
 * itself is as small as the ball until the main process is asked to grow it; the ball then keeps the corner
 * (`anchor`) it had on screen.
 */
const DeskAssistantPage: React.FC = () => {
  const { t } = useTranslation();
  const { state, loaded, reload, hideReminder, hideUnread } = useDeskState();
  const commands = useDeskCommands();
  const actions = useDeskActions({ hideUnread, reload });
  const compose = useDeskCompose();
  const [expanded, setExpanded] = useState(false);
  const [closing, setClosing] = useState(false);
  const [anchor, setAnchor] = useState<DeskAnchor | null>(null);
  const [tab, setTab] = useState<DeskTab>('messages');
  // Each of these modules reads its data only while the panel is open on its tab; nothing is read for a closed ball.
  const cron = useDeskCron(expanded && tab === 'cron');
  const apps = useDeskApps(expanded && tab === 'apps');
  const usage = useDeskUsage(expanded && tab === 'status');
  const [attention, setAttention] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const mode = useRef<Mode>('collapsed');
  /** Opened by a click: stays open when the pointer leaves, until the ball is clicked again. */
  const pinned = useRef(false);
  const inside = useRef(false);
  const sending = useRef(false);
  sending.current = commands.sending;
  /** A conversation is open in the conversation window: the panel stays open beside it. */
  const conversationOpen = useRef(false);
  conversationOpen.current = Boolean(state.openConversationId);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(null);
  const dragged = useRef(false);
  /** The main process moves the ball with the pointer: from `dragStart` until the drop (by the page or by itself). */
  const dragActive = useRef(false);
  const body = useRef<HTMLDivElement | null>(null);
  /** How tall the panel is asked to be now. */
  const panelHeight = useRef(PANEL_HEIGHT);

  const clearTimers = (): void => {
    clearTimeout(hoverTimer.current);
    clearTimeout(leaveTimer.current);
    clearTimeout(clickTimer.current);
  };

  /** The panel is gone on screen already (the main process closed it, or a drag began). */
  const markCollapsed = useCallback(() => {
    pinned.current = false;
    mode.current = 'collapsed';
    panelHeight.current = PANEL_HEIGHT;
    setExpanded(false);
    setClosing(false);
    setAnchor(null);
  }, []);

  const collapse = useCallback(async () => {
    pinned.current = false;
    if (mode.current !== 'expanded') return;
    mode.current = 'collapsing';
    // The panel fades out first, then the window shrinks; the ball keeps its corner the whole time, so nothing jumps.
    if (!reducedMotion()) {
      setClosing(true);
      await wait(CLOSE_ANIMATION_MS);
      if (mode.current !== 'collapsing') return;
    }
    setExpanded(false);
    setClosing(false);
    await deskWindowRequest('collapse').catch((): null => null);
    if (mode.current !== 'collapsing') return;
    mode.current = 'collapsed';
    panelHeight.current = PANEL_HEIGHT;
    setAnchor(null);
  }, []);

  const closeWhenIdle = useCallback(() => {
    clearTimeout(leaveTimer.current);
    if (mode.current !== 'expanded' || pinned.current || inside.current) return;
    // Not while a conversation is open beside the panel: the two belong together.
    if (conversationOpen.current) return;
    // Not while the user is typing an instruction or one is being sent.
    if (typing() || sending.current) {
      leaveTimer.current = setTimeout(closeWhenIdle, LEAVE_RETRY_MS);
      return;
    }
    void collapse();
  }, [collapse]);

  const expand = useCallback(
    async (pin: boolean) => {
      if (pin) pinned.current = true;
      if (mode.current !== 'collapsed') return;
      mode.current = 'expanding';
      try {
        // Opened by a click: the panel takes the keyboard, so a click anywhere else closes it.
        const opened = await deskWindowRequest<{ anchor: DeskAnchor }>('expand', { focus: pin });
        if (mode.current !== 'expanding') return;
        mode.current = 'expanded';
        setAnchor(opened.anchor);
        setExpanded(true);
        setNow(Date.now());
        reload();
        // The pointer may have left while the window was growing.
        if (!inside.current) leaveTimer.current = setTimeout(closeWhenIdle, LEAVE_CLOSE_MS);
      } catch (error) {
        console.warn('[DeskAssistant] could not open the panel:', error);
        markCollapsed();
      }
    },
    [closeWhenIdle, markCollapsed, reload]
  );

  // The window is shown only once the page is drawn, so no empty or white window ever appears.
  useEffect(() => {
    const timer = setTimeout(() => void deskWindowRequest('ready').catch((): null => null), 50);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => deskAssistant.collapsed.on(markCollapsed), [markCollapsed]);

  /** The drag is over: the page lets go, and the click that ended it does not count as a click on the ball. */
  const letGo = useCallback(() => {
    dragActive.current = false;
    press.current = null;
    setDragging(false);
    dragged.current = true;
    setTimeout(() => {
      dragged.current = false;
    }, CLICK_DELAY_MS);
  }, []);

  /** Drops the ball: the main process stops moving it; the panel comes back if a conversation was open beside it. */
  const finishDrag = useCallback(() => {
    if (!dragActive.current) return;
    letGo();
    void deskWindowRequest('dragEnd')
      .catch((): null => null)
      .then(() => {
        // The panel and the conversation window were hidden for the drag: both come back at the new place.
        if (conversationOpen.current) void expand(false);
      });
  }, [expand, letGo]);

  // The main process dropped the ball by itself (the pointer rested, or the drag ran too long).
  useEffect(
    () =>
      deskAssistant.dragEnded.on(() => {
        if (!dragActive.current) return;
        letGo();
        if (conversationOpen.current) void expand(false);
      }),
    [expand, letGo]
  );

  // The release can reach the page somewhere else than the ball (the ball lost its hold on the pointer while its
  // window moved): a release anywhere in the window drops it.
  // A move with the left button no longer down means the release went missing: the ball is dropped too.
  useEffect(() => {
    if (!dragging) return undefined;
    const onMove = (event: PointerEvent): void => {
      if ((event.buttons & 1) === 0) finishDrag();
    };
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('mouseup', finishDrag);
    window.addEventListener('pointermove', onMove);
    return () => {
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('mouseup', finishDrag);
      window.removeEventListener('pointermove', onMove);
    };
  }, [dragging, finishDrag]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = deskAssistant.attention.on(() => {
      setAttention(true);
      clearTimeout(timer);
      timer = setTimeout(() => setAttention(false), ATTENTION_MS);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, []);

  // Whether the pointer is over the window at all (the ball, the panel, or the gap between them).
  useEffect(() => {
    const root = document.documentElement;
    const enter = (): void => {
      inside.current = true;
      clearTimeout(leaveTimer.current);
    };
    const leave = (): void => {
      inside.current = false;
      clearTimeout(hoverTimer.current);
      clearTimeout(leaveTimer.current);
      leaveTimer.current = setTimeout(closeWhenIdle, LEAVE_CLOSE_MS);
    };
    root.addEventListener('mouseenter', enter);
    root.addEventListener('mouseleave', leave);
    return () => {
      root.removeEventListener('mouseenter', enter);
      root.removeEventListener('mouseleave', leave);
    };
  }, [closeWhenIdle]);

  useEffect(() => {
    if (!expanded) return undefined;
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, [expanded]);

  // A list that does not fit asks the window for a taller panel (up to the limit); the ball's corner does not move.
  // The panel goes back to its normal height the next time it is opened.
  useEffect(() => {
    const list = body.current;
    if (!expanded || !list) return;
    const missing = list.scrollHeight - list.clientHeight;
    if (missing <= 0 || panelHeight.current >= PANEL_MAX_HEIGHT) return;
    const height = Math.min(PANEL_MAX_HEIGHT, panelHeight.current + missing);
    panelHeight.current = height;
    void deskWindowRequest('expand', { height }).catch((): null => null);
  });

  // The conversation window was closed: the panel closes by itself again once the pointer is away.
  const openConversationId = state.openConversationId;
  useEffect(() => {
    if (openConversationId || mode.current !== 'expanded' || inside.current) return;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(closeWhenIdle, LEAVE_CLOSE_MS);
  }, [openConversationId, closeWhenIdle]);

  useEffect(() => clearTimers, []);

  // A click on a conversation row: that conversation is shown in the conversation window beside the panel (the
  // window that is open switches to it; a second one is never opened).
  const selectConversation = useCallback(
    (conversationId: string) => {
      void deskWindowRequest('openConversation', { conversationId })
        .then(reload)
        .catch((error: unknown) => console.warn('[DeskAssistant] could not open the conversation:', error));
    },
    [reload]
  );

  const open = useCallback((target: DeskOpenTarget) => {
    void openDeskTarget(target).catch((error: unknown) => console.warn('[DeskAssistant] could not open:', error));
  }, []);

  const dismiss = useCallback((conversationId: string) => {
    void deskWindowRequest('dismiss', { conversationId }).catch((): null => null);
  }, []);

  // 「不用回」: once the Messages module has closed the reminder it leaves the list (and the badge) at once.
  const recordNoReply = commands.dismissReminder;
  const dismissReminder = useCallback(
    async (reminder: InboxReminder) => {
      if (await recordNoReply(reminder)) hideReminder(reminder.id);
    },
    [recordNoReply, hideReminder]
  );

  const onBallEnter = (): void => {
    clearTimeout(hoverTimer.current);
    if (mode.current === 'collapsed' && !press.current)
      hoverTimer.current = setTimeout(() => void expand(false), HOVER_OPEN_MS);
  };

  const onBallClick = (): void => {
    if (dragged.current) {
      dragged.current = false;
      return;
    }
    clearTimeout(hoverTimer.current);
    clearTimeout(clickTimer.current);
    // Decided a moment later: a second click makes it a double-click instead.
    clickTimer.current = setTimeout(() => {
      if (mode.current === 'collapsed') void expand(true);
      else if (mode.current === 'expanded') {
        if (pinned.current) void collapse();
        else pinned.current = true;
      }
    }, CLICK_DELAY_MS);
  };

  const onBallDoubleClick = (): void => {
    clearTimeout(clickTimer.current);
    open({ kind: 'home' });
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    // The ball still follows the pointer (its release got lost): a press of any button drops it right here.
    if (dragActive.current) {
      event.preventDefault();
      finishDrag();
      return;
    }
    if (event.button !== 0) return;
    press.current = { x: event.screenX, y: event.screenY, dragging: false };
    // Keeps the pointer's moves coming when it leaves the small window.
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const pressed = press.current;
    if (!pressed || pressed.dragging) return;
    const travelled = Math.hypot(event.screenX - pressed.x, event.screenY - pressed.y);
    // Also not a drag when the distance is unknown.
    if (!(travelled > DRAG_THRESHOLD)) return;
    pressed.dragging = true;
    dragActive.current = true;
    clearTimers();
    // A drag moves the ball alone: the main process closes an open panel as the drag starts.
    markCollapsed();
    setDragging(true);
    void deskWindowRequest('dragStart').catch((): null => null);
  };

  const onPointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    press.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    finishDrag();
  };

  const panelWrap = useRef<HTMLDivElement | null>(null);
  const measurePanel = useCallback((): PanelSize | null => {
    const rect = panelWrap.current?.querySelector('[data-testid="desk-panel"]')?.getBoundingClientRect();
    return rect ? { width: rect.width, height: rect.height } : null;
  }, []);
  const resizePanel = useCallback((size: PanelSize | null, done: boolean) => {
    const payload = size ? { width: size.width, height: size.height, done } : { reset: true };
    void deskWindowRequest('resize', payload).catch((): null => null);
  }, []);

  // A click on the empty, transparent room around the panel closes it too (as a click outside the window does).
  const onRootPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (mode.current !== 'expanded' || event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-testid="desk-panel"], [data-testid="desk-ball"], [role="separator"]')) return;
    void collapse();
  };

  const badge = badgeText(state);
  const rootClass = [styles.root, anchor ? styles[anchor.horizontal] : '', anchor ? styles[anchor.vertical] : '']
    .filter(Boolean)
    .join(' ');
  const ballClass = [styles.ball, attention ? styles.attention : '', dragging ? styles.dragging : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClass} data-testid='desk-assistant' data-expanded={expanded} onPointerDown={onRootPointerDown}>
      {expanded ? (
        <div className={styles.panelWrap} ref={panelWrap}>
          {anchor ? <PanelResizer anchor={anchor} measure={measurePanel} onResize={resizePanel} /> : null}
          <DeskPanel
            state={state}
            loaded={loaded}
            tab={tab}
            onTab={setTab}
            closing={closing}
            onCollapse={() => void collapse()}
            commands={commands}
            compose={compose}
            now={now}
            onOpen={open}
            onDismiss={dismiss}
            onDismissReminder={dismissReminder}
            actions={actions}
            cron={cron}
            apps={apps}
            usage={usage}
            bodyRef={body}
            onSelectConversation={selectConversation}
          />
        </div>
      ) : null}
      <div
        className={ballClass}
        role='button'
        tabIndex={-1}
        aria-label={t('desk.title')}
        aria-expanded={expanded}
        data-testid='desk-ball'
        data-dragging={dragging}
        data-attention={attention}
        onMouseEnter={onBallEnter}
        onMouseLeave={() => clearTimeout(hoverTimer.current)}
        onClick={onBallClick}
        onDoubleClick={onBallDoubleClick}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onContextMenu={(event) => {
          event.preventDefault();
          void deskWindowRequest('menu').catch((): null => null);
        }}
      >
        <span className={styles.ballFace}>
          <Robot theme='outline' size='24' strokeWidth={3} fill='currentColor' />
        </span>
        {badge ? (
          <span className={styles.badge} data-testid='desk-badge'>
            {badge}
          </span>
        ) : null}
      </div>
    </div>
  );
};

export default DeskAssistantPage;
