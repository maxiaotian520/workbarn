import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

const account = z.object({
  id: z.string(),
  service: z.string(),
  email: z.string(),
  folder: z.string(),
  unread: z.number(),
  awaiting: z.number(),
  failed: z.boolean(),
  /** The row that stands for all of the account (总对话); empty until it is in Paseo. */
  workspace: z.string(),
});
const app = z.object({ id: z.string(), name: z.string(), folder: z.string() });
/** What Paseo does not know about a row: `at` is when something was last said, in milliseconds. */
const row = z.object({
  at: z.number(),
  from: z.string().optional(),
  subject: z.string().optional(),
  unread: z.boolean().optional(),
  awaiting: z.boolean().optional(),
});

/** Written by sync.mjs every minute (workbarn-home.json). `rows` goes by workspace id. */
export const homeSchema = z.object({
  groupsDir: z.string(),
  accounts: z.array(account),
  apps: z.array(app),
  rows: z.record(z.string(), row),
});
export type Home = z.infer<typeof homeSchema>;
export type Account = z.infer<typeof account>;

export const homeRpc = defineRpc({ name: 'home.read', input: z.object({}), output: homeSchema });
