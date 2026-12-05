/**
 * Window-wide file dropping for every chat input.
 *
 * Chat inputs (the conversation send box, the new-conversation card, the assistant start box) take dropped files
 * through `useDragUpload`, whose handlers mark the element with `data-file-drop`. A file dropped anywhere else in the
 * window used to make Electron open the file in place of the whole app. Now such a drop goes to the nearest visible
 * chat input, and the window itself never navigates to a dropped file. Drops another component already handled
 * (it called preventDefault, e.g. the file tree copying into the workspace) are left alone.
 */

const DROP_TARGET = '[data-file-drop]';

const hasFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files');

const visible = (element: HTMLElement): boolean => element.getClientRects().length > 0;

/** Distance from a point to a rectangle (0 when inside). */
const distance = (rect: DOMRect, x: number, y: number): number => {
  const dx = Math.max(rect.left - x, 0, x - rect.right);
  const dy = Math.max(rect.top - y, 0, y - rect.bottom);
  return Math.hypot(dx, dy);
};

/** The visible chat input nearest to the drop point, if any. */
export function nearestDropTarget(root: ParentNode, x: number, y: number): HTMLElement | undefined {
  let best: HTMLElement | undefined;
  let bestDistance = Infinity;
  for (const element of Array.from(root.querySelectorAll<HTMLElement>(DROP_TARGET))) {
    if (!visible(element)) continue;
    const gap = distance(element.getBoundingClientRect(), x, y);
    if (gap < bestDistance) {
      best = element;
      bestDistance = gap;
    }
  }
  return best;
}

/** A copy of a drop event carrying the same files, to hand to another element. */
function dropEvent(source: DragEvent): Event {
  const init = { bubbles: true, cancelable: true, clientX: source.clientX, clientY: source.clientY };
  if (typeof DragEvent === 'function') return new DragEvent('drop', { ...init, dataTransfer: source.dataTransfer });
  // Environments without DragEvent (tests): a plain event with the same data attached.
  const event = new Event('drop', init);
  Object.defineProperties(event, {
    dataTransfer: { value: source.dataTransfer },
    clientX: { value: source.clientX },
    clientY: { value: source.clientY },
  });
  return event;
}

/** Installs the window-wide handlers once; returns a function that removes them. */
export function installFileDropForwarder(doc: Document = document): () => void {
  const onDragOver = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    // Allowing the drop here is what keeps the window from opening the file itself.
    event.preventDefault();
    if (event.dataTransfer && !event.defaultPrevented) event.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    const handled = event.defaultPrevented;
    event.preventDefault();
    if (handled) return;
    const target = nearestDropTarget(doc, event.clientX, event.clientY);
    if (!target || (event.target instanceof Node && target.contains(event.target))) return;
    target.dispatchEvent(dropEvent(event));
  };
  doc.addEventListener('dragover', onDragOver);
  doc.addEventListener('drop', onDrop);
  return () => {
    doc.removeEventListener('dragover', onDragOver);
    doc.removeEventListener('drop', onDrop);
  };
}
