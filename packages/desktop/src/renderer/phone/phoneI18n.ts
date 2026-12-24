/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/// <reference types="vite/client" />
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { DEFAULT_LANGUAGE, normalizeLanguageCode } from '@/common/config/i18n';
import { applyDocumentDirection } from '@renderer/services/i18n/direction';

// Only this page's own texts: the full locale files are many times larger.
const files = import.meta.glob<Record<string, unknown>>('../services/i18n/locales/*/phone.json', {
  eager: true,
  import: 'default',
});

/** Starts in the phone's language; Workbarn's own language takes over once the phone is let in. */
export async function startPhoneI18n(): Promise<void> {
  const resources = Object.fromEntries(
    Object.entries(files).map(([file, phone]) => [file.split('/').at(-2)!, { translation: { phone } }])
  );
  await i18n.use(initReactI18next).init({
    resources,
    lng: normalizeLanguageCode(navigator.language || DEFAULT_LANGUAGE),
    fallbackLng: DEFAULT_LANGUAGE,
    interpolation: { escapeValue: false },
  });
  applyDocumentDirection(i18n.language);
}

export async function setPhoneLanguage(language: string): Promise<void> {
  const next = normalizeLanguageCode(language);
  if (next !== i18n.language) await i18n.changeLanguage(next);
  applyDocumentDirection(next);
}
