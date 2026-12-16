import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeskAnchor } from '../deskApi';
import styles from '../DeskAssistant.module.css';

/** A size of the panel in interface pixels. */
export type PanelSize = { width: number; height: number };

type Props = {
  /** The corner of the window the ball keeps: the panel grows from the opposite edges. */
  anchor: DeskAnchor;
  /** The panel's size now (read when a drag begins). */
  measure: () => PanelSize | null;
  /** The new size while dragging (`done` once at the end); `null` asks for the normal size again. */
  onResize: (size: PanelSize | null, done: boolean) => void;
};

type Axis = 'x' | 'y' | 'both';

/**
 * The panel's free edges and their corner (the sides away from the ball) can be dragged to make the panel bigger or
 * smaller; a double-click on them gives the normal size back. The ball never moves: the window grows away from it.
 */
const PanelResizer: React.FC<Props> = ({ anchor, measure, onResize }) => {
  const { t } = useTranslation();
  const drag = useRef<{ axis: Axis; x: number; y: number; start: PanelSize; frame: number; next: PanelSize } | null>(
    null
  );

  const sizeAt = (event: React.PointerEvent): PanelSize | null => {
    const current = drag.current;
    if (!current) return null;
    // Screen coordinates: they do not change when the window itself moves while it grows.
    const dx = event.screenX - current.x;
    const dy = event.screenY - current.y;
    return {
      width:
        current.axis === 'y' ? current.start.width : current.start.width + (anchor.horizontal === 'right' ? -dx : dx),
      height:
        current.axis === 'x' ? current.start.height : current.start.height + (anchor.vertical === 'bottom' ? -dy : dy),
    };
  };

  const onPointerDown = (axis: Axis) => (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const start = measure();
    if (!start) return;
    event.preventDefault();
    event.stopPropagation();
    drag.current = { axis, x: event.screenX, y: event.screenY, start, frame: 0, next: start };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    const size = sizeAt(event);
    if (!current || !size) return;
    current.next = size;
    // One request per frame is enough.
    if (current.frame) return;
    current.frame = requestAnimationFrame(() => {
      if (drag.current !== current) return;
      current.frame = 0;
      onResize(current.next, false);
    });
  };

  const onPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    const size = sizeAt(event) ?? current.next;
    if (current.frame) cancelAnimationFrame(current.frame);
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    // A press without a move (or the first half of a double-click) changes nothing.
    if (size.width === current.start.width && size.height === current.start.height) return;
    onResize(size, true);
  };

  const grip = (axis: Axis, className: string, testId: string) => (
    <div
      className={`${styles.resizer} ${className}`}
      role='separator'
      aria-orientation={axis === 'y' ? 'horizontal' : 'vertical'}
      aria-label={t('desk.resize')}
      title={t('desk.resize')}
      data-testid={testId}
      onPointerDown={onPointerDown(axis)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onDoubleClick={() => onResize(null, true)}
    />
  );

  const xSide = anchor.horizontal === 'right' ? styles.resizeLeft : styles.resizeRight;
  const ySide = anchor.vertical === 'bottom' ? styles.resizeTop : styles.resizeBottom;
  const corner =
    styles[
      `resize${anchor.vertical === 'bottom' ? 'Top' : 'Bottom'}${anchor.horizontal === 'right' ? 'Left' : 'Right'}`
    ];
  return (
    <>
      {grip('x', xSide, 'desk-resize-x')}
      {grip('y', ySide, 'desk-resize-y')}
      {grip('both', corner, 'desk-resize-corner')}
    </>
  );
};

export default PanelResizer;
