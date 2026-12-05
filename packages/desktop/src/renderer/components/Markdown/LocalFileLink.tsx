/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { createContext, useCallback, useContext } from 'react';
import { Button, Message, Tooltip } from '@arco-design/web-react';
import { Copy, Download } from '@icon-park/react';
import { iconColors } from '@/renderer/styles/colors';
import { downloadFileFromPath } from '@/renderer/utils/file/download';
import { copyText } from '@/renderer/utils/ui/clipboard';
import { useTranslation } from 'react-i18next';
import type { LocalFileLinkReference } from './markdownUtils';

type LocalFileLinkProps = {
  reference: LocalFileLinkReference;
  children?: React.ReactNode;
  onOpen?: (path: string, reference?: LocalFileLinkReference) => void | Promise<void>;
};

/**
 * What clicking a local file link does. Pages without a preview panel (e.g. the
 * inbox) provide `download`, so the click saves the file instead of opening an
 * invisible preview.
 */
export const LocalFileLinkModeContext = createContext<'preview' | 'download'>('preview');

const LocalFileLink: React.FC<LocalFileLinkProps> = ({ reference, children, onOpen }) => {
  const { t } = useTranslation();
  const mode = useContext(LocalFileLinkModeContext);
  const { filePath, line, rawReference } = reference;
  const fallbackLabel = filePath.split(/[\\/]/).pop() || filePath;
  const label = children || fallbackLabel;
  const textLabel =
    React.Children.toArray(children)
      .map((child) => (typeof child === 'string' || typeof child === 'number' ? String(child) : ''))
      .join('') || fallbackLabel;
  const locationLabel =
    line == null
      ? null
      : `L${line}${reference.endLine == null ? (reference.column == null ? '' : `:${reference.column}`) : `-L${reference.endLine}`}`;
  const download = useCallback(() => {
    // Desktop: the main process saves it (agent outputs often live outside the backend's file sandbox).
    const desktop = window.workbarnAPI;
    const task = desktop
      ? desktop.request('saveFileAs', { path: filePath }).then((saved) => {
          if (saved) Message.success(t('common.saveSuccess', { defaultValue: 'Saved' }));
        })
      : downloadFileFromPath(filePath, fallbackLabel);
    task.catch((error: unknown) => {
      console.error('[LocalFileLink] Failed to download file:', error);
      Message.error(t('messages.downloadFailed', { defaultValue: 'Failed to download' }));
    });
  }, [fallbackLabel, filePath, t]);

  const handleOpen = useCallback(
    (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if (onOpen && mode === 'preview') {
        void onOpen(filePath, reference);
        return;
      }
      download();
    },
    [download, filePath, mode, onOpen, reference]
  );

  const handleDownload = useCallback(
    (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      download();
    },
    [download]
  );

  const handleCopy = useCallback(
    (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      copyText(rawReference).catch(() => {
        Message.error(t('common.copyFailed'));
      });
    },
    [rawReference, t]
  );

  const content = (
    <span className='inline-flex items-center gap-4px max-w-full'>
      <span className='truncate'>{label}</span>
      {locationLabel && (
        <span className='flex-shrink-0 rd-4px bg-fill-2 px-4px text-11px font-mono text-t-secondary'>
          {locationLabel}
        </span>
      )}
    </span>
  );

  return (
    <span
      className='inline-flex items-center gap-2px max-w-full align-baseline'
      data-local-file-path={filePath}
      data-local-file-line={line}
      title={rawReference}
    >
      <Button
        type='text'
        size='mini'
        aria-label={locationLabel ? `${textLabel} ${locationLabel}` : textLabel}
        className='markdown-local-file-link !px-6px !py-2px !h-auto !leading-normal !align-baseline max-w-full !rd-6px'
        onClick={handleOpen}
      >
        {content}
      </Button>
      <Tooltip content={t('common.download', { defaultValue: 'Download' })}>
        <Button
          aria-label={t('common.download', { defaultValue: 'Download' })}
          type='text'
          size='mini'
          className='markdown-local-file-download !p-1px !w-20px !h-20px flex-shrink-0'
          icon={<Download theme='outline' size='14' fill={iconColors.secondary} />}
          onClick={handleDownload}
        />
      </Tooltip>
      <Tooltip content={t('common.copy', { defaultValue: 'Copy' })}>
        <Button
          aria-label={t('common.copy', { defaultValue: 'Copy' })}
          type='text'
          size='mini'
          className='markdown-local-file-copy !p-1px !w-20px !h-20px flex-shrink-0'
          icon={<Copy theme='outline' size='14' fill={iconColors.secondary} />}
          onClick={handleCopy}
        />
      </Tooltip>
    </span>
  );
};

export default LocalFileLink;
