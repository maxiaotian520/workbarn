/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TaskInstructionsButton from '@/renderer/pages/cron/ScheduledTasksPage/TaskInstructionsButton';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('TaskInstructionsButton', () => {
  it('keeps the instructions hidden until the button is clicked', () => {
    render(<TaskInstructionsButton text='Check prices daily' />);

    expect(screen.queryByText('Check prices daily')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('cron.detail.viewInstructions'));

    expect(screen.getByText('cron.detail.instructions')).toBeInTheDocument();
    expect(screen.getByTestId('task-detail-instructions')).toHaveTextContent('Check prices daily');
  });

  it('shows a dash when the task has no instructions', () => {
    render(<TaskInstructionsButton text='' />);

    fireEvent.click(screen.getByText('cron.detail.viewInstructions'));

    expect(screen.getByTestId('task-detail-instructions')).toHaveTextContent('-');
  });
});
