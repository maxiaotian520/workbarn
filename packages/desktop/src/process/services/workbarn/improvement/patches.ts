import fs from 'node:fs';
import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL, executionSelection } from '@/common/platformTypes';
import path from 'node:path';
import { runCommand, cliEnvironment, inside } from '../processTools';
import { object } from '../memory/io';
import { cliPath } from '../updates/CliUpdateService';

export type PatchFile = { path: string; operation: 'write' | 'delete'; content: string };
export type GeneratedPatch = { summary: string; files: PatchFile[] };
export const patchSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'files'],
  properties: {
    summary: { type: 'string' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'operation', 'content'],
        properties: {
          path: { type: 'string' },
          operation: { type: 'string', enum: ['write', 'delete'] },
          content: { type: 'string' },
        },
      },
    },
  },
};

/** Both providers produce a patch in a read-only session; the worker performs bounded writes. */
export async function structuredCli(
  engine: 'claude' | 'codex',
  prompt: string,
  schema: unknown,
  workspace: string,
  output: string,
  cache: string,
  model?: string,
  effort?: string,
  timeout = 45 * 60 * 1000
): Promise<unknown> {
  ({ model, effort } = executionSelection(engine, { model, effort }));
  const environment = { ...cliEnvironment(cache), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (engine === 'codex') {
    const schemaFile = output + '.schema.json';
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    await runCommand(
      cliPath('codex'),
      [
        'exec',
        '--ignore-user-config',
        '--sandbox',
        'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '-c',
        'mcp_servers={}',
        '-c',
        'model_reasoning_effort=' + JSON.stringify(effort || DEFAULT_CODEX_EFFORT),
        '--model',
        model || DEFAULT_CODEX_MODEL,
        '-C',
        workspace,
        '--output-schema',
        schemaFile,
        '--output-last-message',
        output,
        '-',
      ],
      workspace,
      { input: prompt, timeout, env: environment, log: output + '.log' }
    );
    return JSON.parse(fs.readFileSync(output, 'utf8'));
  }
  const raw = await runCommand(
    cliPath('claude'),
    [
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      'plan',
      '--tools',
      'Read,Glob,Grep',
      '--allowedTools',
      'Read,Glob,Grep',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--json-schema',
      JSON.stringify(schema),
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ],
    workspace,
    { input: prompt, timeout, env: environment, log: output + '.log' }
  );
  const result = object(JSON.parse(raw));
  if (result.is_error) throw new Error(String(result.result || 'Claude planning failed.'));
  const value: unknown = result.structured_output || JSON.parse(String(result.result || '{}'));
  fs.writeFileSync(output, JSON.stringify(value, null, 2));
  return value;
}

export function isGovernancePath(file: string): boolean {
  return /(^|\/)(AGENTS\.md|CLAUDE\.md|platformTypes\.ts)$|^scripts\/workbarn\/|^packages\/desktop\/scripts\/|^packages\/desktop\/src\/process\/services\/workbarn\/(?!memory\/context\.ts$)|^packages\/desktop\/src\/process\/bridge\/applicationBridge\.ts$/i.test(
    file
  );
}

/** A plain addition approval never authorizes deleting an existing source file. */
export function canDeleteSource(features: { replaces: string[]; replacementApproved: boolean }[]): boolean {
  return features.length > 0 && features.every((feature) => feature.replaces.length > 0 && feature.replacementApproved);
}

/** Source paths a self-improvement change may touch, whether a CLI edits them or a patch writes them. */
export function assertEditablePath(file: string): string {
  const relative = file.replaceAll('\\', '/');
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split('/').includes('..') ||
    relative.includes(':') ||
    /(^|\/)(\.git|node_modules|data|releases|runtime|\.updates|\.upstreams|\.env)(\/|$)/i.test(relative)
  )
    throw new Error('Patch path is outside editable source.');
  if (isGovernancePath(relative))
    throw new Error(
      'This patch changes update or permission governance and requires a separately reviewed implementation.'
    );
  if (!/^(packages\/desktop\/src\/|tests\/|docs\/|resources\/|core-src\/crates\/)/.test(relative))
    throw new Error('Unsupported source path: ' + relative);
  return relative;
}

/** Refuse links so an edited path can never resolve outside the staging checkout. */
function assertInsideWorkspace(workspace: string, relative: string): void {
  const full = inside(workspace, path.join(workspace, relative));
  let parent = full;
  while (parent !== path.resolve(workspace)) {
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink())
      throw new Error('Patch source links are not allowed.');
    parent = path.dirname(parent);
  }
  if (fs.existsSync(full)) inside(workspace, fs.realpathSync(full));
}

/** Re-check every file a CLI changed directly in the staging checkout against the same rules. */
export function assertEditableChanges(workspace: string, files: string[]): void {
  if (files.length > 200) throw new Error('The change touches too many files for one reviewed improvement.');
  for (const file of files) assertInsideWorkspace(workspace, assertEditablePath(file));
}

export function applyGeneratedPatch(workspace: string, input: unknown, replacementApproved: boolean): GeneratedPatch {
  const row = object(input);
  if (!Array.isArray(row.files) || !row.files.length || row.files.length > 80)
    throw new Error('A non-empty bounded source patch is required.');
  const files: PatchFile[] = row.files.map((value) => {
    const item = object(value);
    const relative = assertEditablePath(String(item.path || ''));
    if (
      !['write', 'delete'].includes(String(item.operation)) ||
      typeof item.content !== 'string' ||
      item.content.length > 1_500_000
    )
      throw new Error('Invalid source operation.');
    if (item.operation === 'delete' && !replacementApproved)
      throw new Error('Deleting existing source requires explicit replacement approval.');
    assertInsideWorkspace(workspace, relative);
    return { path: relative, operation: item.operation as PatchFile['operation'], content: item.content };
  });
  if (new Set(files.map((file) => file.path.toLowerCase())).size !== files.length)
    throw new Error('Patch contains duplicate paths.');
  for (const file of files) {
    const full = inside(workspace, path.join(workspace, file.path));
    if (file.operation === 'delete') {
      if (fs.existsSync(full)) fs.unlinkSync(full);
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file.content);
    }
  }
  return { summary: String(row.summary || ''), files };
}
