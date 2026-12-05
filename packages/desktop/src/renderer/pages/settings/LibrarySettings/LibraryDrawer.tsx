import React, { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Input, Message, Space, Spin } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { LibraryFile, LibraryItem } from '@/common/platformTypes';
import { formatSize, GROUP_KEYS, ORIGIN_LABEL, OWNER_NAMES } from './libraryModel';
import styles from './LibrarySettings.module.css';

const request = async <T,>(action: 'libraryRead' | 'librarySave' | 'libraryReveal', payload: object): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop bridge is unavailable.');
  return (await window.workbarnAPI.request(action, payload as Record<string, unknown>)) as T;
};

/** Shows one rule, memory or skill file; editable files can be changed and saved (a backup is kept first). */
export default function LibraryDrawer({
  item,
  onClose,
  onSaved,
}: {
  item: LibraryItem | null;
  onClose: () => void;
  onSaved: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const [file, setFile] = useState<LibraryFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setFile(null);
    setError(null);
    setDraft(null);
    if (!item) return undefined;
    let disposed = false;
    request<LibraryFile>('libraryRead', { id: item.id })
      .then((loaded) => !disposed && setFile(loaded))
      .catch((cause: Error) => !disposed && setError(cause.message));
    return () => {
      disposed = true;
    };
  }, [item]);

  const save = async (): Promise<void> => {
    if (!file || draft === null) return;
    setSaving(true);
    try {
      const saved = await request<LibraryFile>('librarySave', { id: file.item.id, text: draft, hash: file.hash });
      setFile(saved);
      setDraft(null);
      Message.success(t('settings.library.saved'));
      onSaved();
    } catch (cause) {
      Message.error(t('settings.library.saveFailed', { reason: (cause as Error).message }));
    } finally {
      setSaving(false);
    }
  };
  const reveal = (): void => {
    if (item) void request('libraryReveal', { id: item.id }).catch((cause: Error) => Message.error(cause.message));
  };

  const shown = file?.item ?? item;
  const canEdit = Boolean(file && file.item.editable && !file.truncated);
  return (
    <Drawer
      width={760}
      visible={Boolean(item)}
      title={shown?.name}
      onCancel={onClose}
      footer={null}
      unmountOnExit
      data-testid='library-drawer'
    >
      {shown && (
        <Space direction='vertical' size={12} className='w-full'>
          <Descriptions
            column={2}
            size='small'
            data={[
              { label: t('settings.library.fieldOrigin'), value: t(ORIGIN_LABEL[shown.origin]) },
              { label: t('settings.library.fieldTool'), value: OWNER_NAMES[shown.owner] },
              {
                label: t('settings.library.fieldScope'),
                value: shown.project ?? t('settings.library.global'),
              },
              {
                label: t('settings.library.fieldGroup'),
                value: shown.group ? (GROUP_KEYS[shown.group] ? t(GROUP_KEYS[shown.group]) : shown.group) : '-',
              },
              { label: t('settings.library.fieldSize'), value: formatSize(shown.size) },
              { label: t('settings.library.fieldModified'), value: new Date(shown.modifiedAt).toLocaleString() },
              { label: t('settings.library.fieldPath'), value: shown.path, span: 2 },
            ]}
          />
          <Space>
            <Button onClick={reveal} data-testid='library-reveal'>
              {t('settings.library.reveal')}
            </Button>
            {draft === null ? (
              <Button
                type='primary'
                disabled={!canEdit}
                onClick={() => setDraft(file?.text ?? '')}
                data-testid='library-edit'
              >
                {t('settings.library.edit')}
              </Button>
            ) : (
              <>
                <Button type='primary' loading={saving} onClick={() => void save()} data-testid='library-save'>
                  {t('settings.library.save')}
                </Button>
                <Button disabled={saving} onClick={() => setDraft(null)}>
                  {t('settings.library.cancel')}
                </Button>
              </>
            )}
          </Space>
          {!shown.editable && <Alert type='info' content={t('settings.library.readOnlyHint')} />}
          {file?.truncated && <Alert type='warning' content={t('settings.library.truncated')} />}
          {error && <Alert type='error' content={t('settings.library.loadFailed', { reason: error })} />}
          {!file && !error && <Spin />}
          {file &&
            (draft === null ? (
              <pre className={styles.code}>{file.text}</pre>
            ) : (
              <Input.TextArea
                className={styles.editor}
                value={draft}
                onChange={setDraft}
                autoSize={{ minRows: 16, maxRows: 40 }}
                data-testid='library-editor'
              />
            ))}
        </Space>
      )}
    </Drawer>
  );
}
