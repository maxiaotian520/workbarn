/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { useTeamViewMode } from '@/renderer/pages/team/hooks/useTeamViewMode';

beforeEach(() => localStorage.clear());

test('always opens a team in the shared group chat view, even if another view was saved before', () => {
  expect(renderHook(() => useTeamViewMode('fresh')).result.current[0]).toBe('group');
  localStorage.setItem('team-view-mode-t2', 'single');
  expect(renderHook(() => useTeamViewMode('t2')).result.current[0]).toBe('group');
});

test('a caller can open another view', () => {
  expect(renderHook(() => useTeamViewMode('t1', 'parallel')).result.current[0]).toBe('parallel');
});

test('switching views lasts only while open and is not remembered', () => {
  const { result, unmount } = renderHook(() => useTeamViewMode('t1'));
  act(() => result.current[1]('single'));
  expect(result.current[0]).toBe('single');
  expect(localStorage.getItem('team-view-mode-t1')).toBeNull();
  unmount();
  expect(renderHook(() => useTeamViewMode('t1')).result.current[0]).toBe('group');
});
