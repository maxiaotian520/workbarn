import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { IntelFeedQuery, IntelStatusView } from '@/common/types/intelligence';
import { runCommand } from '../processTools';
import { nextReport } from './clock';
import { intelligenceDir, loadConfig } from './config';
import { readPermission } from './mail/gate';
import { databaseFile } from './store/IntelStore';
import { IntelReader } from './store/reader';

const TASK = 'Workbarn-Intelligence';
const quote = (value: string): string => "'" + value.replace(/'/g, "''") + "'";

/**
 * The Windows task that keeps the collector alive: at sign-in and every five minutes, ignored while it runs. Below
 * normal priority (a task's default), no window, also on battery, no time limit.
 */
export function scheduleScript(root: string): string {
  const node = path.join(root, 'runtime', 'node.exe');
  const worker = path.join(root, 'runtime', 'intelligence-worker.cjs');
  const command = `--headless "${node}" --no-warnings "${worker}" --root "${root}"`;
  return [
    "$ErrorActionPreference='Stop'",
    '$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action=New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\conhost.exe') -Argument ${quote(command)} -WorkingDirectory ${quote(root)}`,
    '$logon=New-ScheduledTaskTrigger -AtLogOn -User $user',
    '$often=New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)',
    '$options=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)',
    '$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    `Register-ScheduledTask -TaskName ${quote(TASK)} -Action $action -Trigger @($logon,$often) -Settings $options -Principal $principal -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${quote(TASK)}`,
  ].join('; ');
}

/** Workbarn's side of the Intelligence module: starts the collector's task and answers the page, read-only. */
export class IntelligenceService {
  readonly directory: string;
  constructor(
    private readonly root: string,
    private readonly platformData = path.join(root, 'data', 'platform'),
    private readonly run: typeof runCommand = runCommand,
    private readonly now: () => Date = () => new Date()
  ) {
    this.directory = intelligenceDir(root);
  }

  /** Registers the task (again: a moved folder or a changed setting takes effect) and starts the collector. */
  async start(): Promise<void> {
    if (process.platform !== 'win32') return;
    if (!fs.existsSync(path.join(this.root, 'runtime', 'intelligence-worker.cjs'))) return;
    await this.run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        Buffer.from(scheduleScript(this.root), 'utf16le').toString('base64'),
      ],
      this.root,
      { timeout: 60_000 }
    );
  }

  async request(payload: Record<string, unknown>): Promise<unknown> {
    const { op, ...query } = payload;
    if (op === 'refresh')
      return this.write(
        (db) => void db.prepare("INSERT INTO requests(kind,at) VALUES('refresh',?)").run(this.now().toISOString())
      );
    if (op === 'pause')
      return this.write(
        (db) =>
          void db
            .prepare("INSERT INTO meta(k,v) VALUES('paused',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .run(query.paused === true ? '1' : '0')
      );
    const reader = IntelReader.open(this.directory);
    if (!reader) return this.empty(op);
    try {
      switch (op) {
        case 'feed':
          return reader.feed(query as IntelFeedQuery);
        case 'board':
          return reader.board(loadConfig(this.directory), this.now());
        case 'folder':
          return reader.folder(
            loadConfig(this.directory),
            this.now(),
            String(query.category ?? ''),
            Number(query.offset ?? 0),
            Number(query.limit ?? 50)
          );
        case 'event':
          return reader.event(String(query.id ?? ''));
        case 'reports':
          return reader.reports(Number(query.offset ?? 0), Number(query.limit ?? 60));
        case 'report':
          return reader.report(String(query.date ?? ''));
        case 'status':
          return reader.status(loadConfig(this.directory), this.platformData, this.now());
        default:
          throw new Error('Unknown intelligence request.');
      }
    } finally {
      reader.close();
    }
  }
  private write(work: (db: DatabaseSync) => void): { ok: boolean } {
    const file = databaseFile(this.directory);
    if (!fs.existsSync(file)) return { ok: false };
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=5000');
      work(db);
      return { ok: true };
    } finally {
      db.close();
    }
  }
  /** Answers before the collector ran for the first time. */
  private empty(op: unknown): unknown {
    switch (op) {
      case 'feed':
      case 'folder':
        return { events: [], total: 0 };
      case 'board': {
        const { keepDays, keepImportantDays } = loadConfig(this.directory);
        return { events: [], folders: [], keepDays, keepImportantDays };
      }
      case 'event':
      case 'report':
        return null;
      case 'reports':
        return [];
      case 'status': {
        const config = loadConfig(this.directory);
        const now = this.now();
        const view: IntelStatusView = {
          collector: 'never',
          paused: false,
          heartbeatAt: null,
          offline: false,
          lastRunAt: null,
          nextRunAt: null,
          nextReportAt: nextReport(now, config.reportTime, config.timeZone).toISOString(),
          intervalMinutes: config.intervalMinutes,
          waitingArticles: 0,
          events: 0,
          articles: 0,
          model: [],
          modelError: '',
          permission: readPermission(this.platformData, config.mailAccount, now),
          mails: [],
          sources: [],
          runs: [],
        };
        return view;
      }
      default:
        throw new Error('Unknown intelligence request.');
    }
  }
}
