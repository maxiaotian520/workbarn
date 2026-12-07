import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoRouteRequest } from '@/common/platformTypes';

vi.mock('@/common', () => ({ ipcBridge: {} }));
vi.mock('@renderer/hooks/editResend/editedTurns', () => ({ buildEditedInput: (input: string) => input }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({
  deriveSelectOption: vi.fn(),
  revalidateAcpConfigOptions: vi.fn(),
}));

import {
  AUTO_PREPARE_DELAY_MS,
  AUTO_PREPARE_KEEP_MS,
  createAutoPreparer,
} from '@/renderer/components/agentThread/autoAgent';

const draft = (text: string, overrides: Partial<AutoRouteRequest> = {}): AutoRouteRequest => ({
  rootId: 'root-1',
  backend: 'claude',
  model: 'opus',
  effort: 'high',
  text,
  hasImage: false,
  ...overrides,
});

describe('createAutoPreparer (speculative Auto triage while typing)', () => {
  let clock: number;
  let pending: Array<() => void>;
  let send: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    pending = [];
    send = vi.fn(() => new Promise<void>((resolve) => pending.push(resolve)));
  });
  afterEach(() => vi.useRealTimers());
  const make = () => createAutoPreparer(send as never, AUTO_PREPARE_DELAY_MS, () => clock);
  const settle = async () => {
    pending.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };

  it('prepares a draft only after it stayed unchanged for the delay', async () => {
    const preparer = make();
    preparer.draft(draft('Plan'));
    await vi.advanceTimersByTimeAsync(500);
    preparer.draft(draft('Plan the trip'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(draft('Plan the trip'));
  });

  it('ignores empty drafts and a cleared draft cancels the waiting one', async () => {
    const preparer = make();
    preparer.draft(draft('   '));
    preparer.draft(null);
    preparer.draft(draft('Plan the trip'));
    preparer.draft(draft(''));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS * 2);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps one request in flight; the newest stable draft goes next', async () => {
    const preparer = make();
    preparer.draft(draft('one'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    preparer.draft(draft('two'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    preparer.draft(draft('three'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(1);
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(draft('three'));
  });

  it('does not prepare the same draft twice while the main process still keeps it', async () => {
    const preparer = make();
    preparer.draft(draft('Plan the trip'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    await settle();
    preparer.draft(draft('Plan the trip'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(1);
    // Another model is another decision.
    preparer.draft(draft('Plan the trip', { model: 'sonnet' }));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(2);
    await settle();
    clock += AUTO_PREPARE_KEEP_MS;
    preparer.draft(draft('Plan the trip'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('a failing request frees the slot, and dispose stops everything', async () => {
    send.mockRejectedValueOnce(new Error('main process gone'));
    const preparer = make();
    preparer.draft(draft('one'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    preparer.draft(draft('two'));
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(2);
    preparer.draft(draft('three'));
    preparer.dispose();
    await vi.advanceTimersByTimeAsync(AUTO_PREPARE_DELAY_MS * 2);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
