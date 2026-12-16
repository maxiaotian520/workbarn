import React, { useCallback, useEffect, useState } from 'react';
import { Select, Switch } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import {
  SCREEN_ASK_DEFAULT_HOLD_MS,
  SCREEN_ASK_MAX_HOLD_MS,
  SCREEN_ASK_MIN_HOLD_MS,
  type ScreenAskSettings,
} from '@/common/types/screenAsk';
import { readScreenAskSettings, writeScreenAskSettings } from '@renderer/pages/screenAsk/screenAskApi';

/** The hold times offered: 0.5 s to 3 s in steps of 0.5 s. */
const HOLD_STEP_MS = 500;
export const HOLD_CHOICES: number[] = Array.from(
  { length: (SCREEN_ASK_MAX_HOLD_MS - SCREEN_ASK_MIN_HOLD_MS) / HOLD_STEP_MS + 1 },
  (_, index) => SCREEN_ASK_MIN_HOLD_MS + index * HOLD_STEP_MS
);

const isSettings = (value: unknown): value is ScreenAskSettings => {
  const row = value as Partial<ScreenAskSettings> | null;
  return Boolean(row && typeof row.enabled === 'boolean' && typeof row.holdMs === 'number');
};

/**
 * 「截图问 AI」: on or off, and how long Alt must be held alone. The main process owns the settings; until it has
 * answered both controls show as loading, never a guessed value. A change that is not stored goes back.
 */
const ScreenAskSwitch: React.FC = () => {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<ScreenAskSettings>({ enabled: true, holdMs: SCREEN_ASK_DEFAULT_HOLD_MS });
  const [resolved, setResolved] = useState(false);

  useEffect(() => {
    let active = true;
    readScreenAskSettings()
      .then((value) => {
        if (!active) return;
        if (isSettings(value)) setSettings(value);
        setResolved(true);
      })
      .catch(() => {
        if (active) setResolved(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const change = useCallback(
    (patch: Partial<ScreenAskSettings>) => {
      const before = settings;
      setSettings({ ...settings, ...patch });
      writeScreenAskSettings(patch)
        .then((stored) => {
          if (isSettings(stored)) setSettings(stored);
        })
        .catch(() => setSettings(before));
    },
    [settings]
  );

  return (
    <div className='flex items-center gap-8px'>
      <span className='text-12px text-t-secondary'>{t('screenAsk.settings.hold')}</span>
      <Select
        size='small'
        className='w-96px'
        value={settings.holdMs}
        disabled={!resolved || !settings.enabled}
        onChange={(holdMs: number) => change({ holdMs })}
        options={HOLD_CHOICES.map((ms) => ({
          value: ms,
          label: t('screenAsk.settings.seconds', { count: ms / 1000 }),
        }))}
        aria-label={t('screenAsk.settings.hold')}
        data-testid='screen-ask-hold'
      />
      <span className='w-4px' />
      <Switch
        checked={settings.enabled}
        loading={!resolved}
        disabled={!resolved}
        onChange={(enabled: boolean) => change({ enabled })}
        data-testid='screen-ask-switch'
      />
    </div>
  );
};

export default ScreenAskSwitch;
