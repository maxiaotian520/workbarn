import fs from 'node:fs';
import path from 'node:path';
import type { PlatformState } from '@/common/platformTypes';
import { nextWeeklyRun } from './updatePolicy';

export function initialState(): PlatformState {
  const settings = {
    enabled: true,
    weekday: 1,
    time: '10:00',
    timezone: 'America/Los_Angeles',
    engine: 'codex' as const,
    analyseAutomatically: true,
  };
  return {
    revision: 0,
    settings,
    lastCheck: null,
    nextCheck: nextWeeklyRun(new Date(), settings),
    busy: null,
    progress: '',
    scheduler: { installed: false, error: null },
    features: [],
    runs: [],
    currentRelease: null,
    previousRelease: null,
    sources: [
      {
        id: 'workbarn',
        repository: 'iOfficeAI/AionUi',
        baseline: '6744099b279b991c17e31c243f0920477bd31cb6',
        observed: '',
        latest: '',
        ahead: 0,
        error: null,
        release: null,
      },
      {
        id: 'workbarncore',
        repository: 'iOfficeAI/AionCore',
        baseline: '47e66d0d151123e973b3fd1e77afcb5671b3f8c5',
        observed: '',
        latest: '',
        ahead: 0,
        error: null,
        release: null,
      },
      {
        id: 'cloudcli',
        repository: 'siteboon/claudecodeui',
        baseline: '7c3049fe8e157f12b7add3e496d8d2fe6fa5c014',
        observed: '',
        latest: '',
        ahead: 0,
        error: null,
        release: null,
      },
    ],
  };
}

/** A short-lived lock and atomic rename coordinate the desktop and scheduled worker. */
export class StateStore {
  readonly file: string;
  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
    this.file = path.join(root, 'updates.json');
    if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, JSON.stringify(initialState(), null, 2));
  }
  read(): PlatformState {
    return JSON.parse(fs.readFileSync(this.file, 'utf8')) as PlatformState;
  }
  async mutate(change: (state: PlatformState) => void): Promise<PlatformState> {
    const lock = this.file + '.lock';
    let descriptor: number | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        descriptor = fs.openSync(lock, 'wx');
        fs.writeSync(descriptor, String(process.pid));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          const pid = Number(fs.readFileSync(lock, 'utf8'));
          try {
            process.kill(pid, 0);
          } catch {
            fs.unlinkSync(lock);
          }
        } catch {
          /* Another writer may have released the lock. */
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    if (descriptor === undefined) throw new Error('Update state is busy. Retry shortly.');
    try {
      const state = this.read();
      change(state);
      state.revision++;
      const temporary = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
      fs.renameSync(temporary, this.file);
      return state;
    } finally {
      fs.closeSync(descriptor);
      fs.unlinkSync(lock);
    }
  }
}
