import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { claudeModel } from './analysis/model';
import { intelligenceDir, loadConfig } from './config';
import { IntelEngine } from './engine';
import { gmailConnection } from './mail/sender';
import { research } from './research';
import { CATALOG, PUSH_ACCOUNTS } from './sources/catalog';
import { Collector } from './sources/collect';
import { fetchPage, fetchSource, pageTitle, readableText } from './sources/fetch';
import { PushClient } from './sources/push';
import { IntelStore } from './store/IntelStore';
import { IntelReader } from './store/reader';

/**
 * The resident collector (`runtime/intelligence-worker.cjs`), started by a Windows task at sign-in and looked after
 * every five minutes. It runs whether or not Workbarn's window is open.
 *
 *   node intelligence-worker.cjs --root <Workbarn folder>                 collect
 *   node intelligence-worker.cjs --root <Workbarn folder> --read <what>   print stored data as JSON (read-only)
 */
const argument = (name: string): string =>
  process.argv.includes(name) ? (process.argv[process.argv.indexOf(name) + 1] ?? '') : '';
const root = argument('--root');
if (!path.isAbsolute(root)) throw new Error('An absolute Workbarn folder is required (--root).');
const directory = intelligenceDir(root);
const TICK_MS = 30_000;

/** Only one collector: the pipe's name can be taken once, and Windows frees it when the process ends in any way. */
function claim(): Promise<net.Server | null> {
  const name =
    'workbarn-intelligence-' + createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 16);
  const server = net.createServer((socket) => socket.destroy());
  return new Promise((resolve) => {
    server.once('error', () => resolve(null));
    server.listen(process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(directory, 'worker.sock'), () =>
      resolve(server)
    );
  });
}

function logger(): (line: string) => void {
  const file = path.join(directory, 'worker.log');
  return (line) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 2_000_000) fs.renameSync(file, file + '.old');
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* A log that cannot be written never stops the work. */
    }
  };
}

/** Whether this program still belongs to the installed release; an older release does not bring one. */
function current(started: string): boolean {
  try {
    if (fingerprint() !== started) return false;
    const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current-release.json'), 'utf8')) as { path?: string };
    return fs.existsSync(
      path.join(String(pointer.path), 'resources', 'workbarn', 'shared-runtime', 'intelligence-worker.cjs')
    );
  } catch {
    // A file being replaced right now: looked at again on the next round.
    return true;
  }
}
const fingerprint = (): string => {
  const stat = fs.statSync(__filename);
  return stat.size + ':' + stat.mtimeMs;
};

async function collect(): Promise<void> {
  fs.mkdirSync(directory, { recursive: true });
  const lock = await claim();
  if (!lock) return;
  const log = logger();
  const store = new IntelStore(directory);
  const config = () => loadConfig(directory);
  const collector = new Collector(store, directory, config);
  const engine = new IntelEngine({
    store,
    reader: () => IntelReader.open(directory)!,
    config,
    collect: (clock) => collector.round(clock),
    model: claudeModel(root, directory),
    open: async (url) => {
      try {
        const page = await fetchPage(url);
        return { url: page.url, title: pageTitle(page.html), text: readableText(page.html) };
      } catch {
        return null;
      }
    },
    openFiling: async (url) => {
      const answer = await fetchSource(url);
      return answer.status === 'ok' ? answer.body : '';
    },
    openMail: () => gmailConnection(root, config().mailAccount)(),
    platformData: path.join(root, 'data', 'platform'),
    now: () => new Date(),
    log,
  });
  const wire = CATALOG.find((source) => source.kind === 'push')!;
  const push = new PushClient({
    url: wire.url,
    accounts: PUSH_ACCOUNTS,
    cursor: () => Number(store.source(wire.id).cursor) || 0,
    onEvent: (event) => {
      if (store.meta('paused') !== '1') engine.receive(event);
    },
    onState: ({ connected, error }) => {
      if (connected) store.sourceOk(wire.id, new Date().toISOString(), { fresh: false });
      else store.sourceFailed(wire.id, new Date().toISOString(), error);
    },
  });
  const started = fingerprint();
  log(`started, process ${process.pid}`);
  if (!config().disabledSources.includes(wire.id)) push.start();
  let running = false;
  const leave = (reason: string): void => {
    log('stopped: ' + reason);
    push.stop();
    store.close();
    lock.close();
    process.exit(0);
  };
  const beat = (): void => {
    store.setMeta('heartbeat', new Date().toISOString());
    push.check();
    if (running) return;
    // Replaced by a newer version: the Windows task starts that one within five minutes.
    if (!current(started)) return leave('another version is installed');
    running = true;
    engine
      .tick()
      .catch((error: unknown) =>
        log('tick failed: ' + (error instanceof Error ? (error.stack ?? error.message) : String(error)))
      )
      .finally(() => {
        running = false;
      });
  };
  beat();
  setInterval(beat, TICK_MS);
  process.on('unhandledRejection', (reason) => log('unhandled: ' + String(reason)));
}

if (process.argv.includes('--read')) {
  process.stdout.write(
    JSON.stringify(research(directory, process.argv.slice(process.argv.indexOf('--read') + 1)), null, 1) + '\n'
  );
} else {
  void collect();
}
