import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AppChatContext, AppChatHandover, AppChatSettings, AppLaunch, InstalledApp } from '@/common/platformTypes';
import type { MemoryStore } from '../memory/MemoryStore';
import { atomicWrite, canonical, hash, identity, locked, readJson, safePath } from '../memory/io';
import { appChat, appLaunch, localAppUrl } from './policy';
import { gpuEnvironment } from '@process/utils/gpu/gpuPreference';
import { claudeRoots, importDevelopmentMemory } from './legacyMemory';

/** Largest context file read into a conversation, and the most context text one conversation gets. */
const MAX_CONTEXT_FILE_BYTES = 256 * 1024;
const MAX_CONTEXT_CHARS = 200_000;
/** Handed-over conversations waiting for an app's dock: `<data>/apps/chat-handovers/<app id>/<key>.json`. */
const HANDOVER_DIR = 'chat-handovers';
const MAX_HANDOVER_CHARS = 60_000;
const HANDOVER_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** A context file's text, or null when it is missing, not a file, too large or (through a link) outside `root`. */
function readContextFile(root: string, file: string): string | null {
  try {
    const actual = fs.realpathSync(path.resolve(root, file));
    const relative = path.relative(root, actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    const stat = fs.statSync(actual);
    if (!stat.isFile() || stat.size > MAX_CONTEXT_FILE_BYTES) return null;
    return fs.readFileSync(actual, 'utf8').replace(/^﻿/, '');
  } catch {
    return null;
  }
}

/** A short setting of a handover (a model, an effort) as text; anything else is ''. */
const text = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 120) : '');

/** The registry links original sources. All integration state belongs to Workbarn data. */
export class AppsService {
  readonly directory: string;
  constructor(readonly memory: MemoryStore) {
    this.directory = safePath(memory.dataRoot, 'apps');
  }
  /** Registry entries; an invalid `chat` block (e.g. edited by hand) is left out instead of breaking the list. */
  list(): InstalledApp[] {
    const apps = readJson<{ version: number; apps: InstalledApp[] }>(safePath(this.directory, 'registry.json'), {
      version: 1,
      apps: [],
    }).apps;
    // Freshly parsed rows: normalized in place.
    for (const row of apps) {
      if (row.chat === undefined) continue;
      try {
        row.chat = appChat(row.chat);
      } catch {
        delete row.chat;
      }
    }
    return apps;
  }
  get(id: string): InstalledApp {
    const app = this.list().find((row) => row.id === id);
    if (!app) throw new Error('Unknown installed application.');
    return app;
  }
  async install(input: Record<string, unknown>, allow: (root: string) => string): Promise<InstalledApp> {
    const name = String(input.name || '').trim();
    if (!name || name.length > 100) throw new Error('Enter an application name.');
    const url = localAppUrl(String(input.url || ''));
    const workspace = canonical(allow(String(input.workspace || '')));
    // undefined keeps the saved launcher, null removes it; a new one is validated before anything is written.
    const launch: AppLaunch | null | undefined =
      input.launch === undefined ? undefined : input.launch === null ? null : appLaunch(input.launch);
    // The same for the chat settings: undefined keeps them, null removes them.
    const chat: AppChatSettings | null | undefined =
      input.chat === undefined ? undefined : input.chat === null ? null : appChat(input.chat);
    const project = await this.memory.register(workspace, { sidebar: true });
    const id = 'app_' + hash(identity(workspace) + ':' + new URL(url).origin).slice(0, 24);
    return locked(safePath(this.directory, 'registry.lock'), () => {
      const apps = this.list();
      const previous = apps.find((row) => row.id === id);
      const app: InstalledApp = {
        ...previous,
        id,
        name,
        url,
        projectId: project.id,
        workspace,
        installedAt: previous?.installedAt || new Date().toISOString(),
        microphone: input.microphone === true,
      };
      if (launch === null) delete app.launch;
      else if (launch) app.launch = launch;
      // Start with Workbarn: only kept with a launcher; undefined keeps the saved choice.
      if (input.autoStart !== undefined) app.autoStart = input.autoStart === true;
      if (!app.autoStart || !app.launch) delete app.autoStart;
      if (chat === null) delete app.chat;
      else if (chat) app.chat = chat;
      if (previous) apps.splice(apps.indexOf(previous), 1, app);
      else apps.push(app);
      atomicWrite(safePath(this.directory, 'registry.json'), { version: 1, apps });
      if (launch || (launch === null && previous?.launch))
        this.memory.audit({ action: 'app-launch-configured', app: id, command: launch?.command ?? null });
      return app;
    });
  }
  async remove(id: string): Promise<void> {
    this.get(id);
    await locked(safePath(this.directory, 'registry.lock'), () =>
      atomicWrite(safePath(this.directory, 'registry.json'), {
        version: 1,
        apps: this.list().filter((row) => row.id !== id),
      })
    );
  }
  async health(id: string): Promise<{ online: boolean; status?: number }> {
    try {
      const response = await fetch(localAppUrl(this.get(id).url), {
        redirect: 'manual',
        signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
      return { online: response.status >= 200 && response.status < 400, status: response.status };
    } catch {
      return { online: false };
    }
  }
  /**
   * What the app's chat dock needs for a new conversation: the connections to attach, the permission mode and the
   * hidden first-message context (the app, its standing instructions and the text of its context files). Context
   * files are read here, inside the app workspace only; unreadable ones are reported in `missing`.
   */
  chatContext(id: string): AppChatContext {
    const app = this.get(id);
    const chat = app.chat ?? {};
    const root = canonical(app.workspace);
    const missing: string[] = [];
    const files: string[] = [];
    let budget = MAX_CONTEXT_CHARS;
    for (const file of chat.contextFiles ?? []) {
      const text = readContextFile(root, file);
      if (text === null || text.length > budget) {
        missing.push(file);
        continue;
      }
      budget -= text.length;
      files.push(`<file path="${file}">\n${text}\n</file>`);
    }
    const context = [
      `Workbarn app conversation about the app "${app.name}" (${app.url}), opened from the 「项目对话」 panel beside the app.`,
      `Project folder: ${app.workspace}. This conversation works in that folder and uses that project's memory.`,
      chat.mcp?.length ? `Connections attached for this app: ${chat.mcp.join(', ')}.` : '',
      chat.instructions ? `Standing instructions for this app:\n${chat.instructions}` : '',
      files.length ? `Project files given as background (check facts with your tools):\n${files.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return { mcp: chat.mcp ?? [], permission: chat.permission ?? 'ask', context, missing };
  }
  /**
   * Conversations handed over to this app's 「项目对话」 and not started yet, oldest first. Each is one JSON file
   * (`request`, optional `engine`, `model`, `effort`) written by whoever hands the conversation over; a file that
   * cannot be read or has no request is left out, not deleted.
   */
  chatHandovers(id: string): AppChatHandover[] {
    const directory = safePath(this.directory, HANDOVER_DIR, this.get(id).id);
    let names: string[];
    try {
      names = fs
        .readdirSync(directory)
        .filter((name) => name.endsWith('.json') && HANDOVER_KEY.test(name.slice(0, -5)))
        .toSorted();
    } catch {
      return [];
    }
    const handovers: AppChatHandover[] = [];
    for (const name of names) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8').replace(/^\uFEFF/, '')) as Record<
          string,
          unknown
        >;
        const request = typeof raw.request === 'string' ? raw.request.trim().slice(0, MAX_HANDOVER_CHARS) : '';
        if (!request) continue;
        handovers.push({
          key: name.slice(0, -5),
          request,
          ...(raw.engine === 'claude' || raw.engine === 'codex' ? { engine: raw.engine } : {}),
          ...(text(raw.model) ? { model: text(raw.model) } : {}),
          ...(text(raw.effort) ? { effort: text(raw.effort) } : {}),
        });
      } catch (error) {
        console.warn('[AppChatHandover] Skipped an unreadable handover:', name, error);
      }
    }
    return handovers;
  }
  /** The dock started this handover's conversation: it is not offered again. */
  chatHandoverDone(id: string, key: string): void {
    if (!HANDOVER_KEY.test(key)) throw new Error('Unknown handover.');
    fs.rmSync(safePath(this.directory, HANDOVER_DIR, this.get(id).id, `${key}.json`), { force: true });
  }
  async importMemory(id: string): Promise<unknown> {
    const app = this.get(id);
    const directory = safePath(this.directory, 'imports', id);
    return locked(safePath(directory, 'import.lock'), () =>
      importDevelopmentMemory(
        this.memory,
        this.memory.project(app.projectId),
        directory,
        os.homedir(),
        claudeRoots(this.memory.platformRoot)
      )
    );
  }
  /**
   * Makes sure the app's service answers: reuses a running one, otherwise starts its saved launcher and waits until
   * the address answers (cold starts can take a while). Concurrent calls for one app share a single start.
   */
  start(id: string): Promise<AppStartResult> {
    const pending = this.starting.get(id);
    if (pending) return pending;
    const work = this.startOnce(id).finally(() => this.starting.delete(id));
    this.starting.set(id, work);
    return work;
  }
  /** At Workbarn startup: starts, in the background, every app marked to start with Workbarn that is offline. */
  startMarked(): void {
    for (const app of this.list())
      if (app.autoStart && app.launch)
        void this.start(app.id).catch((error: Error) =>
          console.warn(`[Workbarn] App ${app.id} did not start with Workbarn:`, error.message)
        );
  }
  private readonly starting = new Map<string, Promise<AppStartResult>>();
  /** Services this Workbarn started that are still running: a slow one is waited for again, not started twice. */
  private readonly children = new Map<string, { child: ChildProcess; log: string }>();
  private async startOnce(id: string): Promise<AppStartResult> {
    const app = this.get(id);
    if ((await this.health(id)).online) return { reused: true };
    const running = this.children.get(id);
    if (running && running.child.exitCode === null && running.child.signalCode === null) {
      await this.waitReady(id, running.child, running.log);
      return { started: true, pid: running.child.pid };
    }
    if (!app.launch) throw new Error('This application is offline. Start its existing service, then refresh.');
    const command = fs.realpathSync(app.launch.command);
    if (!fs.statSync(command).isFile() || !path.isAbsolute(command))
      throw new Error('Application executable is missing.');
    const cwd = canonical(app.workspace);
    const directory = safePath(this.directory, 'logs', id);
    fs.mkdirSync(directory, { recursive: true });
    const log = safePath(directory, 'service.log');
    const env = await gpuEnvironment();
    const output = fs.openSync(log, 'a');
    let child: ChildProcess;
    try {
      // Detached in its own process group, so the service keeps running after Workbarn (or whoever opened the
      // app) exits; output goes to Workbarn's log for the app.
      child = spawn(command, app.launch.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: ['ignore', output, output],
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
    } finally {
      fs.closeSync(output);
    }
    this.memory.audit({ action: 'app-service-start', app: id, pid: child.pid });
    this.children.set(id, { child, log });
    child.once('exit', () => {
      if (this.children.get(id)?.child === child) this.children.delete(id);
    });
    await this.waitReady(id, child, log);
    return { started: true, pid: child.pid };
  }
  /** Polls the app address until it answers; fails early when the service exits, or after `readyTimeoutMs`. */
  private async waitReady(id: string, child: ChildProcess, log: string): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if ((await this.health(id)).online) return;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          `The application service exited (code ${child.exitCode ?? child.signalCode}) before it answered. Log: ${log}\n${tail(log)}`
        );
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    throw new Error(
      `The application service was started but did not answer within ${Math.round(this.readyTimeoutMs / 1000)} s. Log: ${log}`
    );
  }
  /** How long a started service may take to answer (overridable for tests). */
  readyTimeoutMs = READY_TIMEOUT_MS;
}

export type AppStartResult = { reused: true } | { started: true; pid?: number };

/** A started service gets this long to answer before the start counts as failed; cold starts can take a while. */
const READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 500;

/** The last lines of a service log, for the error shown when the service exits at once. */
function tail(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-12).join('\n').trim();
  } catch {
    return '';
  }
}
