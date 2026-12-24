import React from 'react';
import { Button, Tooltip } from '@arco-design/web-react';
import { Close, Pencil, RectangleOne } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { ScreenAskMode } from '@/common/types/screenAsk';
import styles from './ScreenAsk.module.css';

/**
 * The small bar at the top centre of the overlay: 方块 (drag a rectangle), 自定义 (draw a loop) and 取消, with a
 * one-line hint for the current mode below it, and how to leave when it was opened by mistake.
 */
const ModeToolbar: React.FC<{
  mode: ScreenAskMode;
  onMode: (mode: ScreenAskMode) => void;
  onCancel: () => void;
}> = ({ mode, onMode, onCancel }) => {
  const { t } = useTranslation();
  const item = (value: ScreenAskMode, label: string, icon: React.ReactNode): React.ReactElement => (
    <Tooltip content={label} position='bottom' mini>
      <Button
        size='small'
        type={mode === value ? 'primary' : 'text'}
        icon={icon}
        aria-label={label}
        aria-pressed={mode === value}
        onClick={() => onMode(value)}
        data-testid={`screen-ask-mode-${value}`}
      />
    </Tooltip>
  );
  return (
    <div className={styles.toolbar} data-testid='screen-ask-toolbar'>
      <div className={styles.toolbarButtons} role='toolbar' aria-label={t('screenAsk.select.toolbar')}>
        <Button.Group>
          {item('rect', t('screenAsk.select.rect'), <RectangleOne theme='outline' size='16' />)}
          {item('freehand', t('screenAsk.select.freehand'), <Pencil theme='outline' size='16' />)}
          <Tooltip content={t('screenAsk.select.cancel')} position='bottom' mini>
            <Button
              size='small'
              type='text'
              icon={<Close theme='outline' size='16' />}
              aria-label={t('screenAsk.select.cancel')}
              onClick={onCancel}
              data-testid='screen-ask-cancel'
            />
          </Tooltip>
        </Button.Group>
      </div>
      <span className={styles.hint} data-testid='screen-ask-hint'>
        {mode === 'rect' ? t('screenAsk.select.rectHint') : t('screenAsk.select.freehandHint')}
      </span>
      <span className={styles.escHint} data-testid='screen-ask-esc-hint'>
        {t('screenAsk.select.escHint')}
      </span>
    </div>
  );
};

export default ModeToolbar;
