import React from 'react';
import { Button, Dropdown, Menu, Tooltip } from '@arco-design/web-react';
import { History } from '@icon-park/react';
import classNames from 'classnames';
import type { TChatConversation } from '@/common/config/storage';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';

const backendOf = (row: TChatConversation): string =>
  row.assistant?.backend || ((row.extra ?? {}) as { backend?: string }).backend || '';

/** Earlier conversations of one embedded chat, newest first; choosing one reopens it as it was left. */
export default function ChatHistoryMenu({
  rows,
  currentId,
  label,
  hint,
  emptyLabel,
  testId,
  onOpen,
  onShow,
}: {
  rows: TChatConversation[];
  currentId: string | null;
  label: string;
  hint: string;
  emptyLabel: string;
  testId: string;
  onOpen: (id: string) => void;
  /** Called when the list opens (to refresh it). */
  onShow?: () => void;
}): React.ReactElement {
  const menu = (
    <Menu
      style={{ maxHeight: 420, width: 300 }}
      onClickMenuItem={(id) => {
        if (rows.some((row) => row.id === id)) onOpen(id);
      }}
    >
      {rows.length === 0 ? (
        <Menu.Item key='empty' disabled>
          {emptyLabel}
        </Menu.Item>
      ) : (
        rows.map((row) => (
          <Menu.Item key={row.id} data-testid={`${testId}-item`}>
            <div className='flex flex-col py-2px leading-18px'>
              <span className={classNames('truncate', row.id === currentId && 'font-bold')}>{row.name}</span>
              <span className='text-12px text-t-secondary'>
                {row.assistant?.name || agentLabel(backendOf(row))} ·{' '}
                {new Date(row.modified_at || row.created_at).toLocaleString([], {
                  month: 'numeric',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </div>
          </Menu.Item>
        ))
      )}
    </Menu>
  );
  return (
    <Dropdown droplist={menu} trigger='click' position='br' onVisibleChange={(visible) => visible && onShow?.()}>
      <Tooltip content={hint}>
        <Button size='small' icon={<History theme='outline' size='12' />} data-testid={testId}>
          {label}
        </Button>
      </Tooltip>
    </Dropdown>
  );
}
