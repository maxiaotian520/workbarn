import fs from 'node:fs';
import path from 'node:path';
import type { UpdateSettings } from '@/common/platformTypes';
import { runCommand } from '../processTools';

const TASK_NAME = 'Workbarn-UpstreamWeekly';
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const quote = (value: string): string => "'" + value.replace(/'/g, "''") + "'";

/** Install one current-user task owned by this platform, never a Codex-chat automation. */
export async function installSchedule(root: string, settings: UpdateSettings): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Background weekly scheduling currently requires Windows.');
  const node = path.join(root, 'runtime', 'node.exe');
  const worker = path.join(root, 'runtime', 'update-worker.cjs');
  if (!fs.existsSync(node) || !fs.existsSync(worker)) throw new Error('The checking worker has not been built.');
  const command = settings.enabled
    ? '$trigger=New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek ' +
      weekdays[settings.weekday] +
      ' -At ' +
      quote(settings.time) +
      '; ' +
      '$action=New-ScheduledTaskAction -Execute ' +
      quote(node) +
      ' -Argument ' +
      quote('"' + worker + '" --root "' + root + '" --check') +
      ' -WorkingDirectory ' +
      quote(root) +
      '; ' +
      '$options=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2); ' +
      '$principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited; ' +
      'Register-ScheduledTask -TaskName ' +
      quote(TASK_NAME) +
      ' -Action $action -Trigger $trigger -Settings $options -Principal $principal -Force | Out-Null'
    : 'if(Get-ScheduledTask -TaskName ' +
      quote(TASK_NAME) +
      ' -ErrorAction SilentlyContinue){Unregister-ScheduledTask -TaskName ' +
      quote(TASK_NAME) +
      ' -Confirm:$false}';
  const script = "$ErrorActionPreference='Stop'; " + command;
  await runCommand(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    root,
    { timeout: 30000 }
  );
}
