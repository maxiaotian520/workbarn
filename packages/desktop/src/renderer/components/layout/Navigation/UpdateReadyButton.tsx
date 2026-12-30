/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React, { useState } from 'react';
import { Button, Message, Popover, Space, Typography } from '@arco-design/web-react';
import { Attention, Refresh } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { PendingUpdate } from '@/common/platformTypes';

const CHECK_EVERY_MS = 60_000;

/**
 * Tab bar button shown while a prepared update waits (or the last one could not be finished). Nothing happens by
 * itself: the new version starts when the user restarts here, quits and reopens Workbarn, or restarts the computer.
 */
export default function UpdateReadyButton({ busy }: { busy: number }): React.ReactElement | null {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const { data } = useSWR(
    'workbarn/pending-update',
    async () => ((await window.workbarnAPI?.request('pendingUpdate')) as PendingUpdate | null | undefined) ?? null,
    { refreshInterval: CHECK_EVERY_MS }
  );
  if (!data) return null;
  const failed = data.state === 'failed';
  const label = t(failed ? 'update.workbarn.readyFailedTitle' : 'update.workbarn.readyTitle');
  const restart = async (): Promise<void> => {
    setRestarting(true);
    try {
      await window.workbarnAPI?.request('restart');
    } catch (error) {
      setRestarting(false);
      Message.error(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <Popover
      trigger='click'
      position='br'
      popupVisible={open}
      onVisibleChange={setOpen}
      content={
        <div className='w-300px max-w-full' data-testid='update-ready-panel'>
          <Typography.Text bold>{label}</Typography.Text>
          {data.title && <div className='mt-4px text-12px text-t-secondary'>{data.title}</div>}
          <div className='mt-8px'>{t(failed ? 'update.workbarn.readyFailedText' : 'update.workbarn.readyText')}</div>
          {failed && data.error && <div className='mt-4px text-12px text-t-secondary break-words'>{data.error}</div>}
          {!failed && busy > 0 && (
            <div className='mt-8px text-warning'>{t('update.workbarn.readyBusy', { n: busy })}</div>
          )}
          {!failed && (
            <Space className='mt-12px'>
              <Button type='primary' size='small' loading={restarting} onClick={() => void restart()}>
                {t('update.workbarn.readyRestart')}
              </Button>
              <Button size='small' disabled={restarting} onClick={() => setOpen(false)}>
                {t('update.workbarn.readyLater')}
              </Button>
            </Space>
          )}
        </div>
      }
    >
      <Button
        type='text'
        size='small'
        status={failed ? 'danger' : 'success'}
        data-testid='update-ready-button'
        icon={failed ? <Attention theme='outline' size='16' /> : <Refresh theme='outline' size='16' />}
      >
        {label}
      </Button>
    </Popover>
  );
}
