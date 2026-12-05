import { Tag, Tooltip } from '@arco-design/web-react';
import { BookOpen, Brain, Browser, FolderOpen, Plus, Plug } from '@icon-park/react';
import classNames from 'classnames';
import React from 'react';
import type { McpPresetGlyph } from './presets';
import styles from './McpConnections.module.css';

export type McpCardStatus = 'connected' | 'attention' | 'failed' | 'unknown';

export type McpConnectionCardProps = {
  name: string;
  logo?: string;
  glyph?: McpPresetGlyph;
  /** One-line detail under the name (source, transport). */
  detail: string;
  /** Present for configured connections; omitted for "available" preset cards. */
  status?: McpCardStatus;
  statusText?: string;
  tags?: string[];
  muted?: boolean;
  onClick: () => void;
  'data-testid'?: string;
};

const GLYPHS: Record<McpPresetGlyph, React.ReactNode> = {
  browser: <Browser theme='outline' size='20' />,
  book: <BookOpen theme='outline' size='20' />,
  folder: <FolderOpen theme='outline' size='20' />,
  thinking: <Brain theme='outline' size='20' />,
  plug: <Plug theme='outline' size='20' />,
};

/** App-style tile used for both connected and available MCP connections. */
const McpConnectionCard: React.FC<McpConnectionCardProps> = ({
  name,
  logo,
  glyph,
  detail,
  status,
  statusText,
  tags,
  muted,
  onClick,
  'data-testid': testId,
}) => (
  <div
    role='button'
    tabIndex={0}
    data-testid={testId}
    className={classNames(styles.card, muted && styles.muted)}
    onClick={onClick}
    onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onClick();
      }
    }}
  >
    <div className={styles.logoBox}>
      {logo ? (
        <span className={styles.logo} style={{ maskImage: `url("${logo}")`, WebkitMaskImage: `url("${logo}")` }} />
      ) : (
        GLYPHS[glyph ?? 'plug']
      )}
    </div>
    <div className='flex-1 min-w-0'>
      <div className='flex items-center gap-6px'>
        <span className='text-14px font-medium text-t-primary truncate'>{name}</span>
        {tags?.map((tag) => (
          <Tag key={tag} size='small' className='flex-none'>
            {tag}
          </Tag>
        ))}
      </div>
      <div className='text-12px text-t-secondary truncate mt-2px'>{detail}</div>
    </div>
    {status ? (
      <Tooltip content={statusText}>
        <span className={classNames(styles.statusDot, styles[status])} data-status={status} />
      </Tooltip>
    ) : (
      <Plus theme='outline' size='16' className='flex-none text-t-secondary' />
    )}
  </div>
);

export default McpConnectionCard;
