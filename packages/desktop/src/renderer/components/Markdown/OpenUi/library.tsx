/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The renderers of Workbarn's OpenUI components (their shapes are `common/chat/openui/library.ts`): Arco components only.
 * Buttons never act on their own; they hand an action to the block (see `OpenUiBlock`), which can only send a
 * message to the conversation or offer a web link.
 */

import {
  createLibrary,
  parseStructuredRules,
  useFormName,
  useFormValidation,
  useGetFieldValue,
  useIsStreaming,
  useSetDefaultValue,
  useStateField,
  useTriggerAction,
  FormNameContext,
  FormValidationContext,
  useCreateFormValidation,
  type ActionPlan,
  type ComponentRenderer,
  type DefinedComponent,
  type Library,
} from '@openuidev/react-lang';
import {
  Button as ArcoButton,
  Card as ArcoCard,
  Input,
  InputNumber,
  Select,
  Table as ArcoTable,
  Tag,
} from '@arco-design/web-react';
import classNames from 'classnames';
import React, { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { OPENUI_COMPONENTS, OPENUI_ROOT } from '@/common/chat/openui/library';
import Chart, { type ChartSeries } from './Chart';
import styles from './OpenUi.module.css';

type Tone = 'default' | 'secondary' | 'success' | 'warning' | 'danger' | undefined;
type Cell = string | number | boolean | null;

const toneClass = (tone: Tone): string | undefined => (tone && tone !== 'default' ? styles[tone] : undefined);

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

const Stack: ComponentRenderer<{ children?: unknown; direction?: string }> = ({ props, renderNode }) => (
  <div className={classNames(styles.stack, props.direction === 'horizontal' && styles.row)}>
    {renderNode(props.children)}
  </div>
);

const Card: ComponentRenderer<{ title?: string; children?: unknown; tag?: string }> = ({ props, renderNode }) => (
  <ArcoCard
    size='small'
    title={str(props.title)}
    extra={props.tag ? <Tag size='small'>{props.tag}</Tag> : undefined}
    bordered
  >
    <div className={styles.stack}>{renderNode(props.children)}</div>
  </ArcoCard>
);

const Text: ComponentRenderer<{ content?: string; tone?: Tone }> = ({ props }) => (
  <p className={classNames(styles.text, toneClass(props.tone))}>{str(props.content)}</p>
);

const Stat: ComponentRenderer<{ label?: string; value?: string | number; note?: string; tone?: Tone }> = ({
  props,
}) => (
  <div className={styles.stat}>
    <div className={styles.statLabel}>{str(props.label)}</div>
    <div className={classNames(styles.statValue, toneClass(props.tone))}>
      {typeof props.value === 'number' ? props.value.toLocaleString() : str(props.value)}
    </div>
    {props.note && <div className={styles.statNote}>{props.note}</div>}
  </div>
);

/** Numbers sort as numbers (also "12.5%" or "1,200"), everything else as text. */
const sortValue = (cell: Cell): number | string => {
  if (typeof cell === 'number') return cell;
  const text = str(cell).trim();
  const number = Number(text.replace(/[,%\s]/g, ''));
  return text && Number.isFinite(number) ? number : text.toLowerCase();
};

export const compareCells = (a: Cell, b: Cell): number => {
  const x = sortValue(a);
  const y = sortValue(b);
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  return String(x).localeCompare(String(y));
};

const Table: ComponentRenderer<{ columns?: string[]; rows?: Cell[][] }> = ({ props }) => {
  const columns = (props.columns ?? []).map(str);
  const rows = (props.rows ?? []).filter(Array.isArray);
  const data = useMemo(
    () =>
      rows.map((row, index) => {
        const record: Record<string, Cell | number> = { key: index };
        columns.forEach((_, i) => {
          record['c' + i] = row[i] ?? null;
        });
        return record;
      }),
    [rows, columns]
  );
  return (
    <ArcoTable
      size='small'
      border
      scroll={{ x: true }}
      pagination={data.length > 20 ? { pageSize: 20, size: 'mini' } : false}
      data={data}
      columns={columns.map((title, i) => ({
        title,
        dataIndex: 'c' + i,
        sorter: (a: Record<string, Cell>, b: Record<string, Cell>) => compareCells(a['c' + i], b['c' + i]),
        render: (value: Cell) => (typeof value === 'boolean' ? (value ? '✓' : '✗') : str(value)),
      }))}
    />
  );
};

const ChartBlock: ComponentRenderer<{
  kind?: 'bar' | 'line';
  labels?: string[];
  series?: ChartSeries[];
  title?: string;
}> = ({ props }) => (
  <Chart
    kind={props.kind === 'line' ? 'line' : 'bar'}
    labels={(props.labels ?? []).map(str)}
    series={Array.isArray(props.series) ? props.series : []}
    title={props.title}
  />
);

const Button: ComponentRenderer<{ label?: string; action?: unknown; variant?: string }> = ({ props }) => {
  const triggerAction = useTriggerAction();
  const formName = useFormName();
  const streaming = useIsStreaming();
  const validation = useFormValidation();
  const label = str(props.label);
  return (
    <ArcoButton
      size='small'
      type={props.variant === 'secondary' ? 'secondary' : 'primary'}
      status={props.variant === 'danger' ? 'danger' : undefined}
      disabled={streaming}
      onClick={() => {
        // A form's required fields are checked before its values are sent.
        if (validation && !validation.validateForm()) return;
        void triggerAction(label, formName, props.action as ActionPlan | undefined);
      }}
    >
      {label}
    </ArcoButton>
  );
};

const Buttons: ComponentRenderer<{ buttons?: unknown }> = ({ props, renderNode }) => (
  <div className={styles.buttons}>{renderNode(props.buttons)}</div>
);

const Form: ComponentRenderer<{ name?: string; fields?: unknown; buttons?: unknown }> = ({ props, renderNode }) => {
  const validation = useCreateFormValidation();
  return (
    <FormValidationContext.Provider value={validation}>
      <FormNameContext.Provider value={str(props.name) || 'form'}>
        <div role='form' className={styles.form}>
          {renderNode(props.fields)}
          <div className='mt-8px'>{renderNode(props.buttons)}</div>
        </div>
      </FormNameContext.Provider>
    </FormValidationContext.Provider>
  );
};

const REQUIRED = parseStructuredRules({ required: true });

const Field: ComponentRenderer<{
  name?: string;
  label?: string;
  kind?: string;
  options?: string[];
  value?: string;
  required?: boolean;
}> = ({ props }) => {
  const { t } = useTranslation();
  const name = str(props.name) || str(props.label) || 'field';
  const formName = useFormName();
  const streaming = useIsStreaming();
  const validation = useFormValidation();
  const getFieldValue = useGetFieldValue();
  const field = useStateField(name, props.value);
  // A prefilled value counts as the answer when the user leaves it as it is.
  useSetDefaultValue({
    formName,
    componentType: 'Field',
    name,
    existingValue: getFieldValue(formName, name),
    defaultValue: props.value,
  });
  useEffect(() => {
    if (streaming || !props.required || !validation) return undefined;
    validation.registerField(name, REQUIRED, () => field.value);
    return () => validation.unregisterField(name);
  }, [field, name, props.required, streaming, validation]);
  const value = field.value === undefined || field.value === null ? '' : String(field.value);
  const change = (next: unknown): void => {
    field.setValue(next === undefined || next === null ? '' : String(next));
    validation?.clearFieldError(name);
  };
  const error = validation?.getFieldError(name);
  const kind = props.kind ?? 'text';
  const control =
    kind === 'select' ? (
      <Select size='small' value={value || undefined} onChange={change} disabled={streaming}>
        {(props.options ?? []).map((option) => (
          <Select.Option key={option} value={option}>
            {option}
          </Select.Option>
        ))}
      </Select>
    ) : kind === 'number' ? (
      <InputNumber
        size='small'
        value={value === '' ? undefined : Number(value)}
        onChange={change}
        disabled={streaming}
      />
    ) : kind === 'textarea' ? (
      <Input.TextArea value={value} onChange={change} disabled={streaming} autoSize={{ minRows: 2, maxRows: 8 }} />
    ) : (
      <Input size='small' value={value} onChange={change} disabled={streaming} />
    );
  return (
    <div className='flex flex-col gap-4px'>
      <span className='text-13px text-t-secondary'>
        {str(props.label) || name}
        {props.required ? ' *' : ''}
      </span>
      {control}
      {error && <span className={classNames('text-12px', styles.danger)}>{t('messages.openUi.required')}</span>}
    </div>
  );
};

const RENDERERS: Record<string, ComponentRenderer<never>> = {
  Stack,
  Card,
  Text,
  Stat,
  Table,
  Chart: ChartBlock,
  Button,
  Buttons,
  Form,
  Field,
} as Record<string, ComponentRenderer<never>>;

/** The library the renderer draws with: the shared component shapes with the renderers above. */
export const OPENUI_LIBRARY: Library = createLibrary({
  components: OPENUI_COMPONENTS.map(
    (component) => ({ ...component, component: RENDERERS[component.name] }) as DefinedComponent
  ),
  root: OPENUI_ROOT,
}) as unknown as Library;
