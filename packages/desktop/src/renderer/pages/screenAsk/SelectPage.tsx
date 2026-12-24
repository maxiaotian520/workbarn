import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import { SCREEN_ASK_AUTO, type ScreenAskMode, type ScreenAskShot } from '@/common/types/screenAsk';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import { replyAgents } from '@renderer/pages/inbox/MailAiChat';
import AskCard, { type CopyState } from './AskCard';
import ModeToolbar from './ModeToolbar';
import SelectionLayer from './SelectionLayer';
import {
  addLoopPoint,
  boxFromCorners,
  cropSelection,
  isUsableSelection,
  otherMode,
  placeCard,
  screenRectOf,
  selectionBox,
  type Point,
  type Selection,
  type Size,
} from './selection';
import {
  onScreenAskReset,
  onScreenAskShot,
  screenAskCancel,
  screenAskCopy,
  screenAskReady,
  screenAskSave,
  screenAskShot,
  screenAskSubmit,
} from './screenAskApi';
import styles from './ScreenAsk.module.css';

/** The card's size before it could be measured. */
const CARD_SIZE: Size = { width: 400, height: 150 };

/** The window's size in page pixels. */
const windowSize = (): Size => ({ width: window.innerWidth, height: window.innerHeight });

/** Mouse side buttons (back / forward): they switch the mode here instead of navigating. */
const isSideButton = (button: number): boolean => button === 3 || button === 4;

/** The keyboard is in a text field (the question): mode keys are typed text there. */
const typing = (): boolean => {
  const tag = document.activeElement?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
};

/** A menu or picker that is open (the agent list) takes Escape for itself; a mere tooltip does not. */
const popupOpen = (): boolean =>
  Array.from(document.querySelectorAll('.arco-trigger')).some(
    (element) => element.getClientRects().length > 0 && !element.querySelector('.arco-tooltip-content')
  );

/** The agent shown before the user picks one: last time's, when it is still offered; else Auto. */
export function defaultAgent(lastAgent: string, agents: Assistant[]): string {
  if (lastAgent && (lastAgent === SCREEN_ASK_AUTO || agents.some((row) => row.id === lastAgent))) return lastAgent;
  return SCREEN_ASK_AUTO;
}

/**
 * The selection overlay of one display (`#/screen-ask/select?display=<id>`): kept loaded and hidden until the main
 * process has a screenshot for it. It then shows the frozen screen, dimmed; the user marks a rectangle or draws a
 * loop, and the marked part is copied to the clipboard at once. The card beside it then takes a question for an agent,
 * or saves the part to Downloads; Enter without a question closes with the copy. Escape leaves at any point; right-click steps back (the card, then everything).
 */
const SelectPage: React.FC = () => {
  const { t } = useTranslation();
  const [query] = useSearchParams();
  const displayId = query.get('display') ?? '';
  const [shot, setShot] = useState<ScreenAskShot | null>(null);
  const [mode, setMode] = useState<ScreenAskMode>('rect');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [question, setQuestion] = useState('');
  const [agentChoice, setAgentChoice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('copying');
  const [cardSize, setCardSize] = useState<Size>(CARD_SIZE);
  const [view, setView] = useState<Size>(windowSize);
  const image = useRef<HTMLImageElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const start = useRef<Point | null>(null);
  const current = useRef<Selection | null>(null);
  const drawnSession = useRef('');
  /** The marked part copied last (each one is copied once). */
  const copied = useRef<Selection | null>(null);
  /** That copy: whether the picture got onto the clipboard. */
  const copyJob = useRef<Promise<boolean> | null>(null);

  const { data: assistants } = useSWR('assistants.list', () => ipcBridge.assistants.list.invoke());
  const agents = useMemo(() => replyAgents(assistants ?? []), [assistants]);
  const agent = agentChoice ?? defaultAgent(shot?.lastAgent ?? '', agents);

  const reset = useCallback(() => {
    setShot(null);
    setSelection(null);
    setDrawing(false);
    setQuestion('');
    setAgentChoice(null);
    setSending(false);
    setSaving(false);
    start.current = null;
    current.current = null;
    drawnSession.current = '';
    copied.current = null;
    copyJob.current = null;
  }, []);

  useEffect(() => {
    const measure = (): void => setView(windowSize());
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Loaded: the main process may now ask this window to show a screenshot.
  useEffect(() => {
    void screenAskReady(displayId, '').catch((error: unknown) => console.warn('[ScreenAsk] not ready:', error));
  }, [displayId]);

  useEffect(() => {
    const stopShot = onScreenAskShot(({ session }) => {
      void screenAskShot(displayId, session)
        .then((next) => {
          reset();
          setView(windowSize());
          setShot(next);
          setMode(next.mode === 'freehand' ? 'freehand' : 'rect');
        })
        .catch((error: unknown) => console.warn('[ScreenAsk] screenshot unavailable:', error));
    });
    const stopReset = onScreenAskReset(reset);
    return () => {
      stopShot();
      stopReset();
    };
  }, [displayId, reset]);

  /** The screenshot is on screen: the main process shows the window now. */
  const drawn = useCallback(() => {
    if (!shot || drawnSession.current === shot.session) return;
    drawnSession.current = shot.session;
    void screenAskReady(displayId, shot.session).catch((error: unknown) =>
      console.warn('[ScreenAsk] not ready:', error)
    );
  }, [displayId, shot]);

  const cancel = useCallback(() => {
    if (!shot) return;
    const session = shot.session;
    reset();
    void screenAskCancel(session).catch((error: unknown) => console.warn('[ScreenAsk] cancel failed:', error));
  }, [reset, shot]);

  /** One step back: a marked part is dropped (to mark again); with nothing marked the screen ask ends. */
  const back = useCallback(() => {
    if (selection || drawing) {
      start.current = null;
      current.current = null;
      setDrawing(false);
      setSelection(null);
      return;
    }
    cancel();
  }, [cancel, drawing, selection]);

  // The page inherits the app's interface zoom, so a page pixel is not always a screen DIP: both scales come from the
  // window's own size in page pixels (the window covers the display exactly).
  const ratio = shot && view.width > 0 ? shot.width / view.width : 1;
  const dipPerPx = shot && view.width > 0 ? shot.bounds.width / view.width : 1;

  /** Puts a marked part on the clipboard and shows how that went; whether it got there. */
  const copyMarked = useCallback(
    async (marked: Selection): Promise<boolean> => {
      if (!shot || !image.current) return false;
      const show = (state: CopyState): void => {
        if (copied.current === marked) setCopyState(state);
      };
      show('copying');
      try {
        const imagePng = cropSelection(image.current, marked, ratio, shot.width, shot.height);
        await screenAskCopy({ session: shot.session, imagePng, mode: marked.mode });
        show('copied');
        return true;
      } catch (error) {
        console.warn('[ScreenAsk] copy failed:', error);
        show('failed');
        return false;
      }
    },
    [ratio, shot]
  );

  // A finished marking goes to the clipboard by itself; the file in Downloads is only written on request.
  useEffect(() => {
    if (!shot || !selection || drawing || copied.current === selection) return;
    copied.current = selection;
    copyJob.current = copyMarked(selection);
  }, [copyMarked, drawing, selection, shot]);

  /** Enter or 完成: closes once the marked part is on the clipboard; a copy that failed is tried again first. */
  const finish = useCallback(async (): Promise<void> => {
    if (!selection || drawing || sending || saving) return;
    if (copyState === 'failed') copyJob.current = copyMarked(selection);
    if ((await copyJob.current) && copied.current === selection) cancel();
  }, [cancel, copyMarked, copyState, drawing, saving, selection, sending]);

  const beginDraw = (event: React.MouseEvent): void => {
    if (event.button !== 0 || !shot || sending || saving) return;
    event.preventDefault();
    const point = { x: event.clientX, y: event.clientY };
    start.current = point;
    const first: Selection =
      mode === 'rect' ? { mode: 'rect', rect: boxFromCorners(point, point) } : { mode: 'freehand', points: [point] };
    current.current = first;
    setSelection(first);
    setDrawing(true);
  };

  // While drawing, the pointer is followed anywhere in the window, also over the toolbar.
  useEffect(() => {
    if (!drawing) return undefined;
    const move = (event: MouseEvent): void => {
      const from = start.current;
      const last = current.current;
      if (!from || !last) return;
      const point = { x: event.clientX, y: event.clientY };
      const next: Selection =
        last.mode === 'rect'
          ? { mode: 'rect', rect: boxFromCorners(from, point) }
          : { mode: 'freehand', points: addLoopPoint(last.points, point) };
      if (next === last) return;
      current.current = next;
      setSelection(next);
    };
    const up = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const finished = current.current;
      start.current = null;
      setDrawing(false);
      setSelection(finished && isUsableSelection(finished) ? finished : null);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
  }, [drawing]);

  // Keys: Tab / R / F switch the mode, Enter finishes, Escape leaves (what was copied stays on the clipboard).
  useEffect(() => {
    if (!shot) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        if (popupOpen()) return;
        event.preventDefault();
        cancel();
        return;
      }
      if (typing() || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'Enter') {
        // On a focused button Enter presses that button; a typed question is never thrown away.
        if (document.activeElement === document.body && !question.trim()) void finish();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        setMode(otherMode);
      } else if (event.key === 'r' || event.key === 'R') setMode('rect');
      else if (event.key === 'f' || event.key === 'F') setMode('freehand');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cancel, finish, question, shot]);

  // The mouse's side buttons switch the mode; their usual back / forward never runs here.
  useEffect(() => {
    const block = (event: MouseEvent): void => {
      if (isSideButton(event.button)) event.preventDefault();
    };
    const toggle = (event: MouseEvent): void => {
      if (!isSideButton(event.button)) return;
      event.preventDefault();
      setMode(otherMode);
    };
    window.addEventListener('mousedown', block);
    window.addEventListener('auxclick', block);
    window.addEventListener('mouseup', toggle);
    return () => {
      window.removeEventListener('mousedown', block);
      window.removeEventListener('auxclick', block);
      window.removeEventListener('mouseup', toggle);
    };
  }, []);

  const showCard = Boolean(shot && selection && !drawing);
  // The card's real size, so it is placed fully inside the window (it grows with the question).
  useLayoutEffect(() => {
    if (!showCard || !card.current) return;
    const { width, height } = card.current.getBoundingClientRect();
    if (width > 0 && height > 0 && (width !== cardSize.width || height !== cardSize.height))
      setCardSize({ width, height });
  });

  const send = async (): Promise<void> => {
    const text = question.trim();
    if (!shot || !selection || !text || sending || saving || !image.current) return;
    setSending(true);
    try {
      const imagePng = cropSelection(image.current, selection, ratio, shot.width, shot.height);
      await screenAskSubmit({
        session: shot.session,
        displayId,
        imagePng,
        rect: screenRectOf(selection, shot.bounds, dipPerPx),
        mode: selection.mode,
        question: text,
        agent,
      });
      reset();
    } catch (error) {
      setSending(false);
      Message.error(
        t('screenAsk.select.submitFailed', { reason: error instanceof Error ? error.message : String(error) })
      );
    }
  };

  /** Keeps the marked part as a file in Downloads; the question is not needed and nothing is asked. */
  const save = async (): Promise<void> => {
    if (!shot || !selection || sending || saving || !image.current) return;
    setSaving(true);
    try {
      const imagePng = cropSelection(image.current, selection, ratio, shot.width, shot.height);
      await screenAskSave({ session: shot.session, imagePng, mode: selection.mode });
      reset();
    } catch (error) {
      setSaving(false);
      Message.error(
        t('screenAsk.select.saveFailed', { reason: error instanceof Error ? error.message : String(error) })
      );
    }
  };

  return (
    <div
      className={styles.overlay}
      onContextMenu={(event) => event.preventDefault()}
      data-testid='screen-ask-select'
      data-mode={mode}
    >
      {shot && (
        <>
          <div
            className={styles.surface}
            onMouseDown={beginDraw}
            onContextMenu={(event) => {
              event.preventDefault();
              back();
            }}
            data-testid='screen-ask-surface'
          >
            <SelectionLayer
              image={shot.dataUrl}
              size={view}
              ratio={ratio}
              selection={selection}
              drawing={drawing}
              onLoad={drawn}
              imageRef={image}
            />
          </div>
          {!drawing && <ModeToolbar mode={mode} onMode={setMode} onCancel={cancel} />}
          {showCard && selection && (
            <AskCard
              ref={card}
              position={placeCard(selectionBox(selection), cardSize, view)}
              question={question}
              onQuestion={setQuestion}
              agents={agents}
              agent={agent}
              onAgent={setAgentChoice}
              sending={sending}
              onSend={() => void send()}
              saving={saving}
              onSave={() => void save()}
              copyState={copyState}
              onDone={() => void finish()}
            />
          )}
        </>
      )}
    </div>
  );
};

export default SelectPage;
