/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '@arco-design/web-react';
import { PreviewOpen } from '@icon-park/react';

type TaskInstructionsButtonProps = {
  text: string;
};

/**
 * Keeps a scheduled task's prompt off the detail page; a small button opens it
 * in a scrollable dialog on demand.
 */
const TaskInstructionsButton: React.FC<TaskInstructionsButtonProps> = ({ text }) => {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);

  return (
    <>
      <Button
        type='text'
        size='mini'
        className='!h-22px w-fit !px-0 !text-14px !text-t-primary hover:!bg-transparent hover:!text-brand'
        icon={<PreviewOpen theme='outline' size={14} className='line-height-0' />}
        onClick={() => setVisible(true)}
      >
        {t('cron.detail.viewInstructions')}
      </Button>
      <Modal
        title={t('cron.detail.instructions')}
        visible={visible}
        footer={null}
        onCancel={() => setVisible(false)}
        alignCenter
        style={{ width: 'min(720px, calc(100vw - 32px))', borderRadius: '12px' }}
        getPopupContainer={() => document.body}
      >
        <div
          data-testid='task-detail-instructions'
          className='max-h-[60vh] overflow-y-auto whitespace-pre-wrap break-words text-14px leading-24px text-t-primary'
        >
          {text || '-'}
        </div>
      </Modal>
    </>
  );
};

export default TaskInstructionsButton;
