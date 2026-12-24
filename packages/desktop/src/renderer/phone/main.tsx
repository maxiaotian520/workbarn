/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import '@arco-design/web-react/es/_util/react-19-adapter';
import '@arco-design/web-react/dist/css/arco.css';
import 'uno.css';
import '../styles/arco-override.css';
import '../styles/themes/index.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import PhoneApp from './PhoneApp';
import { startPhoneI18n } from './phoneI18n';

/** The phone follows its own light or dark setting. */
function followAppearance(): void {
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = (): void => {
    const appearance = dark.matches ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', appearance);
    document.body.setAttribute('arco-theme', appearance);
  };
  dark.addEventListener('change', apply);
  apply();
}

followAppearance();
void startPhoneI18n().then(() => createRoot(document.getElementById('root')!).render(<PhoneApp />));
