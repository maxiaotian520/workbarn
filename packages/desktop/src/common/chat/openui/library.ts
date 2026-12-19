/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The OpenUI component library of Workbarn (https://github.com/thesysdev/openui): what an agent may draw inside a
 * reply with an ```openui-lang block. Only the shape of each component lives here, so the main process can write the
 * prompt from it and the renderer can draw it; the drawing (Arco components) is `renderer/components/Markdown/OpenUi`.
 *
 * Nothing here runs code from a reply: a block can only name these components, and a button can only send a message
 * back to the conversation (or offer a web link the user confirms first).
 */

import { action, createLibrary, defineComponent, type DefinedComponent, type Library } from '@openuidev/lang-core';
import { z } from 'zod/v4';

/** The info string of the fenced block the renderer draws (```openui-lang). */
export const OPENUI_FENCE = 'openui-lang';

/** The component a block's `root` statement calls. */
export const OPENUI_ROOT = 'Stack';

/** Placeholder renderer: lang-core stores it opaquely; the renderer swaps in the real one by name. */
const NONE: null = null;

const tone = z
  .enum(['default', 'secondary', 'success', 'warning', 'danger'])
  .optional()
  .describe('Colour of the text: default, secondary (muted), success, warning or danger');

const Text = defineComponent({
  name: 'Text',
  description: 'A short paragraph of plain text (no Markdown inside).',
  props: z.object({ content: z.string(), tone }),
  component: NONE,
});

const Stat = defineComponent({
  name: 'Stat',
  description: 'One key number with its label, e.g. a total, a count or a percentage; put several in a row Stack.',
  props: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    note: z.string().optional().describe('A short line under the value, e.g. "+3.2% vs yesterday"'),
    tone,
  }),
  component: NONE,
});

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const Table = defineComponent({
  name: 'Table',
  description:
    'A table the user can sort by clicking a column header. Every row has one cell per column, in column order.',
  props: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(cell)),
  }),
  component: NONE,
});

const Chart = defineComponent({
  name: 'Chart',
  description:
    'A bar or line chart. `labels` are the x-axis categories; every series has one value per label, in label order.',
  props: z.object({
    kind: z.enum(['bar', 'line']),
    labels: z.array(z.string()),
    series: z.array(z.object({ name: z.string(), values: z.array(z.number()) })),
    title: z.string().optional(),
  }),
  component: NONE,
});

const Button = defineComponent({
  name: 'Button',
  description:
    'A button. Its action @ToAssistant("…") sends the user\u2019s choice back to you as their next message (inside a Form the field values go with it); @OpenUrl("https://…") offers a web page, which the user confirms first.',
  props: z.object({
    label: z.string(),
    action: action().optional(),
    variant: z.enum(['primary', 'secondary', 'danger']).optional(),
  }),
  component: NONE,
});

const Buttons = defineComponent({
  name: 'Buttons',
  description: 'A row of buttons.',
  props: z.object({ buttons: z.array(Button.ref) }),
  component: NONE,
});

const Field = defineComponent({
  name: 'Field',
  description:
    'One input of a Form. kind: text (default), number, textarea or select (select needs `options`). `value` is the prefilled value.',
  props: z.object({
    name: z.string(),
    label: z.string(),
    kind: z.enum(['text', 'number', 'textarea', 'select']).optional(),
    options: z.array(z.string()).optional(),
    value: z.string().optional(),
    required: z.boolean().optional(),
  }),
  component: NONE,
});

const Form = defineComponent({
  name: 'Form',
  description:
    'A form: its fields, then its buttons. A button with @ToAssistant sends the filled-in values with the message.',
  props: z.object({
    name: z.string(),
    fields: z.array(Field.ref),
    buttons: Buttons.ref,
  }),
  component: NONE,
});

const Stack = defineComponent({
  name: 'Stack',
  description:
    'Lays its children (any components, Cards and Stacks included) out vertically (default) or in a row (horizontal). The root of every block.',
  props: z.object({
    children: z.array(z.any()),
    direction: z.enum(['vertical', 'horizontal']).optional(),
  }),
  component: NONE,
});

const Card = defineComponent({
  name: 'Card',
  description: 'A bordered box with a title around related content.',
  props: z.object({
    title: z.string(),
    children: z.array(z.union([Text.ref, Stat.ref, Table.ref, Chart.ref, Buttons.ref, Form.ref, Stack.ref])),
    tag: z.string().optional().describe('A short label beside the title, e.g. a status'),
  }),
  component: NONE,
});

/** Every component, in the order the prompt lists them. */
export const OPENUI_COMPONENTS: DefinedComponent[] = [
  Stack,
  Card,
  Text,
  Stat,
  Table,
  Chart,
  Buttons,
  Button,
  Form,
  Field,
] as unknown as DefinedComponent[];

/** The library with placeholder renderers (prompt and parsing only). */
export const openUiSchemaLibrary = (): Library =>
  createLibrary({ components: OPENUI_COMPONENTS, root: OPENUI_ROOT }) as unknown as Library;
