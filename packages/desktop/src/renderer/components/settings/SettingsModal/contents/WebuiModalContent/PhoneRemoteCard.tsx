/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { PhonePairing, PhoneRemoteStatus } from '@/common/types/phoneRemote';
import { formatDateTime, formatTime } from '@/renderer/services/i18n/format';
import { Button, Message, Popconfirm, Switch } from '@arco-design/web-react';
import { Phone } from '@icon-park/react';
import { QRCodeSVG } from 'qrcode.react';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Often enough to show a new phone, or Tailscale coming up, while the user watches. */
const REFRESH_MS = 3000;

const request = async <T,>(op: string, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request('phoneRemote', { op, ...payload })) as T;
};

/** 手机遥控: the switch, the one-time pairing code, and the phones that may use it. */
const PhoneRemoteCard: React.FC = () => {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<PhoneRemoteStatus | null>(null);
  const [pairing, setPairing] = useState<(PhonePairing & { known: string[] }) | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const next = await request<PhoneRemoteStatus>('status').catch((): null => null);
    if (!next) return;
    setStatus(next);
    // The code is spent once a new phone is in the list; it is also gone when it expired or the switch went off.
    setPairing((current) =>
      current &&
      next.url &&
      current.expiresAt > Date.now() &&
      next.devices.every((device) => current.known.includes(device.id))
        ? current
        : null
    );
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval((): void => void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const act = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      console.error('[PhoneRemoteCard]', error);
      Message.error(t('phone.settings.failed'));
    }
    await refresh();
    setBusy(false);
  };

  const pair = (): Promise<void> =>
    act(async () => {
      const next = await request<PhonePairing>('pair');
      setPairing({ ...next, known: status?.devices.map((device) => device.id) ?? [] });
    });

  return (
    <div className='px-[12px] md:px-[28px] py-14px bg-2 rd-16px' data-testid='phone-remote-card'>
      <div className='flex items-start gap-8px'>
        <Phone theme='outline' size='18' className='mt-2px shrink-0 text-[rgb(var(--primary-6))]' />
        <div className='min-w-0 flex-1'>
          <div className='text-14px font-500 text-t-primary'>{t('phone.settings.title')}</div>
          <div className='mt-2px text-12px leading-relaxed text-t-secondary'>{t('phone.settings.description')}</div>
        </div>
      </div>
      <div className='flex items-center justify-between gap-12px py-12px'>
        <span className='text-14px text-t-primary'>{t('phone.settings.enable')}</span>
        <Switch
          aria-label={t('phone.settings.enable')}
          checked={status?.enabled ?? false}
          disabled={!status}
          loading={busy}
          onChange={(enabled) => void act(() => request('enable', { enabled }))}
        />
      </div>
      {status?.enabled && status.problem && (
        <div className='pb-12px text-13px text-warning'>{t(`phone.settings.problem.${status.problem}`)}</div>
      )}
      {status?.enabled && status.url && (
        <>
          <div className='flex items-center justify-between gap-12px pb-12px'>
            <span className='text-14px text-t-primary'>{t('phone.settings.address')}</span>
            <span className='select-text font-mono text-13px text-t-secondary'>{status.url}</span>
          </div>
          <div className='pb-12px text-12px leading-relaxed text-t-secondary'>{t('phone.settings.setup')}</div>
          {pairing ? (
            <div className='flex flex-col items-center gap-8px pb-12px'>
              {/* A code needs dark on white to be read by every camera. */}
              <div className='rd-8px bg-white p-12px'>
                <QRCodeSVG value={pairing.url} size={180} level='M' />
              </div>
              <div className='max-w-420px text-center text-12px leading-relaxed text-t-secondary'>
                {t('phone.settings.pairHint', {
                  time: formatTime(pairing.expiresAt, i18n.language, { hour: '2-digit', minute: '2-digit' }),
                })}
              </div>
            </div>
          ) : (
            <Button type='primary' loading={busy} onClick={() => void pair()}>
              {t('phone.settings.pair')}
            </Button>
          )}
        </>
      )}
      {status && (status.enabled || status.devices.length > 0) && (
        <div className='mt-12px border-t border-line pt-12px'>
          <div className='text-13px font-500 text-t-primary'>{t('phone.settings.devices')}</div>
          {!status.devices.length && (
            <div className='mt-6px text-12px text-t-secondary'>{t('phone.settings.noDevices')}</div>
          )}
          {status.devices.map((device) => (
            <div key={device.id} className='flex items-center gap-12px py-6px' data-testid='phone-device'>
              <span className='min-w-0 flex-1 truncate text-13px text-t-primary'>{device.name}</span>
              <span className='text-12px text-t-secondary'>
                {t('phone.settings.lastSeen', { time: formatDateTime(device.lastSeenAt, i18n.language) })}
              </span>
              <Popconfirm
                title={t('phone.unpairConfirm')}
                okText={t('phone.confirm')}
                cancelText={t('phone.cancel')}
                onOk={() => void act(() => request('revoke', { id: device.id }))}
              >
                <Button size='mini' status='danger' disabled={busy}>
                  {t('phone.settings.remove')}
                </Button>
              </Popconfirm>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default PhoneRemoteCard;
