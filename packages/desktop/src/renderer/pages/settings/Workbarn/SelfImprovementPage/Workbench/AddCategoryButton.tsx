import React, { useState } from 'react';
import { Button, Input, Modal, Tooltip, Typography } from '@arco-design/web-react';
import { Plus } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { ImprovementCategory } from '@/common/platformTypes';
import { categoryLabel } from './workbenchModel';

const MAX_NAME = 60;

/** 「+」: asks for a category name (trimmed, unique) and adds it. */
export default function AddCategoryButton({
  categories,
  onAdd,
  onAdded,
  testId = 'workbench-add-category',
}: {
  categories: ImprovementCategory[];
  onAdd: (name: string) => Promise<ImprovementCategory>;
  onAdded?: (category: ImprovementCategory) => void;
  testId?: string;
}): React.ReactElement {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const close = (): void => {
    setVisible(false);
    setName('');
    setError('');
  };
  const submit = async (): Promise<void> => {
    const value = name.replace(/\s+/g, ' ').trim();
    if (!value) {
      setError(t('update.workbench.categoryEmpty'));
      return;
    }
    const key = value.toLocaleLowerCase();
    if (
      categories.some(
        (row) => row.name.toLocaleLowerCase() === key || categoryLabel(row, t).toLocaleLowerCase() === key
      )
    ) {
      setError(t('update.workbench.categoryDuplicate'));
      return;
    }
    setSaving(true);
    try {
      const category = await onAdd(value);
      onAdded?.(category);
      close();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Tooltip content={t('update.workbench.addCategory')}>
        <Button
          size='small'
          shape='circle'
          icon={<Plus theme='outline' size='12' />}
          onClick={() => setVisible(true)}
          aria-label={t('update.workbench.addCategory')}
          data-testid={testId}
        />
      </Tooltip>
      <Modal
        title={t('update.workbench.addCategory')}
        visible={visible}
        onCancel={close}
        onOk={() => void submit()}
        confirmLoading={saving}
        okText={t('update.workbench.addCategoryConfirm')}
        cancelText={t('common.cancel')}
        unmountOnExit
      >
        <Input
          autoFocus
          value={name}
          maxLength={MAX_NAME}
          onChange={(value) => {
            setName(value);
            setError('');
          }}
          onPressEnter={() => void submit()}
          placeholder={t('update.workbench.categoryPlaceholder')}
          data-testid='workbench-category-name'
        />
        {error && (
          <Typography.Text type='error' className='block mt-8px' data-testid='workbench-category-error'>
            {error}
          </Typography.Text>
        )}
      </Modal>
    </>
  );
}
