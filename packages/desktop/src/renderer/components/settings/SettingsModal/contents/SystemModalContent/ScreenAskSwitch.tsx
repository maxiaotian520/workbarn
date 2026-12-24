import React, { useCallback, useEffect, useState } from 'react';
import { Switch } from '@arco-design/web-react';
import type { ScreenAskSettings } from '@/common/types/screenAsk';
import { readScreenAskSettings, writeScreenAskSettings } from '@renderer/pages/screenAsk/screenAskApi';

const isSettings = (value: unknown): value is ScreenAskSettings =>
  typeof (value as Partial<ScreenAskSettings> | null)?.enabled === 'boolean';

/**
 * 「截图问 AI」 on or off. The main process owns the setting; until it has answered the switch shows as loading, never
 * a guessed value. A change that is not stored goes back.
 */
const ScreenAskSwitch: React.FC = () => {
  const [enabled, setEnabled] = useState(true);
  const [resolved, setResolved] = useState(false);

  useEffect(() => {
    let active = true;
    readScreenAskSettings()
      .then((value) => {
        if (!active) return;
        if (isSettings(value)) setEnabled(value.enabled);
        setResolved(true);
      })
      .catch(() => {
        if (active) setResolved(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const change = useCallback((next: boolean) => {
    setEnabled(next);
    writeScreenAskSettings({ enabled: next })
      .then((stored) => {
        if (isSettings(stored)) setEnabled(stored.enabled);
      })
      .catch(() => setEnabled(!next));
  }, []);

  return (
    <Switch
      checked={enabled}
      loading={!resolved}
      disabled={!resolved}
      onChange={change}
      data-testid='screen-ask-switch'
    />
  );
};

export default ScreenAskSwitch;
