import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Empty, Message, Modal, Popconfirm, Space, Spin, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { CheckpointChange, RevertPreview, RevertResult } from '@/common/platformTypes';
import { platformRequest } from './workbenchModel';
import styles from './Workbench.module.css';

const STATUS_COLOR: Record<CheckpointChange['status'], string> = {
  added: 'green',
  modified: 'arcoblue',
  deleted: 'red',
};
const STATUS_LABEL: Record<CheckpointChange['status'], string> = {
  added: 'update.workbench.changeAdded',
  modified: 'update.workbench.changeModified',
  deleted: 'update.workbench.changeDeleted',
};
const SHOWN = 300;

/**
 * 「退回这次修改」: lists the files changed since the conversation's checkpoint, then restores them. Switching back to
 * the release recorded at checkpoint time is a separate choice.
 */
export default function RevertModal({
  conversationId,
  categoryId,
  visible,
  onClose,
}: {
  conversationId: string;
  categoryId: string;
  visible: boolean;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<RevertPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<'files' | 'release' | 'checkpoint' | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      setPreview(await platformRequest<RevertPreview>('improvementRevertPreview', { conversationId }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoading(false);
    }
  }, [conversationId]);
  useEffect(() => {
    if (visible) void load();
    else setPreview(null);
  }, [visible, load]);

  const run = async (kind: 'files' | 'release' | 'checkpoint'): Promise<void> => {
    setWorking(kind);
    try {
      if (kind === 'checkpoint') {
        await platformRequest('improvementCheckpoint', { conversationId, categoryId });
        Message.success(t('update.workbench.checkpointCreated'));
      } else if (kind === 'files') {
        const result = await platformRequest<RevertResult>('improvementRevert', {
          conversationId,
          expected: preview?.current,
        });
        Message.success(t('update.workbench.revertDone', { restored: result.restored, deleted: result.deleted }));
      } else {
        await platformRequest('improvementRevert', { conversationId, mode: 'release' });
        Message.success(t('update.workbench.releaseSwitched'));
      }
      await load();
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const checkpoint = preview?.checkpoint;
  const changes = preview?.changes ?? [];
  const release = preview?.release;
  return (
    <Modal
      title={t('update.workbench.revertTitle')}
      visible={visible}
      onCancel={onClose}
      footer={
        <Space>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          {checkpoint && (
            <Button
              type='primary'
              status='danger'
              disabled={!changes.length || loading}
              loading={working === 'files'}
              onClick={() => void run('files')}
              data-testid='workbench-revert-confirm'
            >
              {t('update.workbench.revertFiles', { count: changes.length })}
            </Button>
          )}
        </Space>
      }
      style={{ width: 720 }}
      unmountOnExit
    >
      {loading && !preview ? (
        <Spin className='w-full py-24px' />
      ) : error ? (
        <Alert type='error' content={error} />
      ) : !checkpoint ? (
        <Space direction='vertical' className='w-full'>
          <Alert type='warning' content={t('update.workbench.noCheckpoint')} />
          <Button loading={working === 'checkpoint'} onClick={() => void run('checkpoint')}>
            {t('update.workbench.createCheckpoint')}
          </Button>
        </Space>
      ) : (
        <Space direction='vertical' className='w-full' size={12}>
          <Typography.Text type='secondary'>
            {t('update.workbench.checkpointAt', { time: new Date(checkpoint.createdAt).toLocaleString() })}
          </Typography.Text>
          <Alert type='warning' content={t('update.workbench.revertWarning')} />
          {changes.length === 0 ? (
            <Empty description={t('update.workbench.noChanges')} />
          ) : (
            <div className={styles.changeList} data-testid='workbench-revert-changes'>
              {changes.slice(0, SHOWN).map((change) => (
                <div key={change.path} className='flex items-center gap-8px'>
                  <Tag size='small' color={STATUS_COLOR[change.status]}>
                    {t(STATUS_LABEL[change.status])}
                  </Tag>
                  <span className='break-all select-text'>{change.path}</span>
                </div>
              ))}
              {changes.length > SHOWN && (
                <Typography.Text type='secondary'>
                  {t('update.workbench.moreChanges', { count: changes.length - SHOWN })}
                </Typography.Text>
              )}
            </div>
          )}
          {release && (
            <div className={styles.releaseBox}>
              <Typography.Text bold>{t('update.workbench.releaseTitle')}</Typography.Text>
              {release.reason === 'same' && (
                <Typography.Paragraph type='secondary'>{t('update.workbench.releaseSame')}</Typography.Paragraph>
              )}
              {release.reason === 'unavailable' && (
                <Typography.Paragraph type='secondary'>{t('update.workbench.releaseUnavailable')}</Typography.Paragraph>
              )}
              {release.reason === 'previous' && (
                <>
                  <Typography.Paragraph type='secondary'>{t('update.workbench.releaseHint')}</Typography.Paragraph>
                  <Popconfirm
                    title={t('update.workbench.releaseConfirm')}
                    onOk={() => void run('release')}
                    okText={t('update.workbench.releaseSwitch')}
                    cancelText={t('common.cancel')}
                  >
                    <Button status='warning' loading={working === 'release'} data-testid='workbench-release-switch'>
                      {t('update.workbench.releaseSwitch')}
                    </Button>
                  </Popconfirm>
                </>
              )}
            </div>
          )}
        </Space>
      )}
    </Modal>
  );
}
