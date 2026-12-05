import { useCallback, useMemo, useState } from 'react';

export type DeskCompose = {
  /** The item whose input box is open; null when none is. Only one is open at a time. */
  openId: string | null;
  /** Opens the input of `id` (closing the one that was open); on the item that is open already, closes it. */
  toggle: (id: string) => void;
  /** Closes the input of `id` if it is the open one. The text typed there is kept. */
  close: (id: string) => void;
  /** The text typed under `id` so far; every item keeps its own. */
  draft: (id: string) => string;
  setDraft: (id: string, text: string) => void;
  /** Forgets the text of `id` (it was sent). */
  clearDraft: (id: string) => void;
};

/**
 * The input boxes of the desk assistant's rows: they open on demand (「起草」, 「继续」), one at a time, and each
 * row keeps what was typed under it, also while another row's box is open or the panel is closed.
 */
export function useDeskCompose(): DeskCompose {
  const [openId, setOpenId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const toggle = useCallback((id: string) => setOpenId((current) => (current === id ? null : id)), []);
  const close = useCallback((id: string) => setOpenId((current) => (current === id ? null : current)), []);
  const draft = useCallback((id: string) => drafts[id] ?? '', [drafts]);
  const setDraft = useCallback((id: string, text: string) => {
    setDrafts((current) => ({ ...current, [id]: text }));
  }, []);
  const clearDraft = useCallback((id: string) => {
    setDrafts((current) => {
      if (!(id in current)) return current;
      const { [id]: _sent, ...rest } = current;
      return rest;
    });
  }, []);

  return useMemo(
    () => ({ openId, toggle, close, draft, setDraft, clearDraft }),
    [openId, toggle, close, draft, setDraft, clearDraft]
  );
}
