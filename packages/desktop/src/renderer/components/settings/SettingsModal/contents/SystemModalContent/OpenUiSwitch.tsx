/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { Switch } from '@arco-design/web-react';
import React, { useCallback, useEffect, useState } from 'react';

type OpenUiSettings = { enabled: boolean };

const request = async (action: 'openUiSettings' | 'openUiSettingsSet', payload: Record<string, unknown> = {}) => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as OpenUiSettings;
};

/**
 * OpenUI (interactive views in replies): on, agents are told how to draw them; off, they are not told (blocks that
 * replies already hold are still drawn). The main process owns the setting; until it answers the switch is loading.
 */
const OpenUiSwitch: React.FC = () => {
  const [enabled, setEnabled] = useState(true);
  const [resolved, setResolved] = useState(false);

  useEffect(() => {
    let active = true;
    request('openUiSettings')
      .then((value) => {
        if (!active) return;
        if (typeof value?.enabled === 'boolean') setEnabled(value.enabled);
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
    (next: boolean) => {
      const before = enabled;
      setEnabled(next);
      request('openUiSettingsSet', { enabled: next })
        .then((stored) => {
          if (typeof stored?.enabled === 'boolean') setEnabled(stored.enabled);
        })
        .catch(() => setEnabled(before));
    },
    [enabled]
  );

  return (
    <Switch checked={enabled} loading={!resolved} disabled={!resolved} onChange={change} data-testid='openui-switch' />
  );
};

export default OpenUiSwitch;
