import React, { useCallback, useEffect, useState } from 'react';
import { Switch } from '@arco-design/web-react';
import { systemSettings } from '@/common/adapter/ipcBridge';

/**
 * The switch 「显示桌面小助手」: shows or closes the desk assistant (the always-on-top ball). The main process owns
 * the setting; until it has answered the switch shows as loading, never a guessed value.
 */
const DeskAssistantSwitch: React.FC = () => {
  const [enabled, setEnabled] = useState(false);
  const [resolved, setResolved] = useState(false);

  useEffect(() => {
    let active = true;
    systemSettings.getDeskAssistantEnabled
      .invoke()
      .then((value) => {
        if (!active) return;
        setEnabled(value);
        setResolved(true);
      })
      .catch(() => {
        if (!active) return;
        setResolved(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const change = useCallback((checked: boolean) => {
    setEnabled(checked);
    systemSettings.setDeskAssistantEnabled.invoke({ enabled: checked }).catch(() => setEnabled(!checked));
  }, []);

  return (
    <Switch
      checked={enabled}
      loading={!resolved}
      disabled={!resolved}
      onChange={change}
      data-testid='desk-assistant-switch'
    />
  );
};

export default DeskAssistantSwitch;
