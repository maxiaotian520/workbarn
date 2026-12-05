import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SPEECH_VOCABULARY,
  LocalSpeechService,
  PRELOAD_DELAY_MS,
  applyVocabulary,
  normalizeNumbers,
  normalizePunctuation,
} from '@/process/services/speech/LocalSpeechService';
import { QWEN_SERVER_SCRIPT } from '@/process/services/speech/qwenServerScript';
import { WHISPER_SERVER_SCRIPT } from '@/process/services/speech/whisperServerScript';

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  kill: ReturnType<typeof vi.fn>;
};

let root: string;
let requests: Array<Record<string, unknown>>;
let reply: (request: Record<string, unknown>) => Record<string, unknown> | null;
let spawned: FakeChild[];

/** A stand-in for the Python worker speaking the same JSON-lines protocol. */
const fakeSpawn = vi.fn(() => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill: vi.fn(() => {
      child.exitCode = 0;
      child.emit('exit', 0);
    }),
  }) as FakeChild;
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk: string) => {
    for (const line of chunk.split('\n').filter(Boolean)) {
      const request = JSON.parse(line) as Record<string, unknown>;
      requests.push(request);
      const answer = reply(request);
      if (answer) child.stdout.write(JSON.stringify({ id: request.id, ...answer }) + '\n');
    }
  });
  spawned.push(child);
  return child;
});

/** Both runtimes set up: Whisper (`venv`) and Qwen3-ASR (`qwen-venv`). */
const install = (): void => {
  for (const [venv, marker] of [
    ['venv', 'installed.json'],
    ['qwen-venv', 'installed-qwen.json'],
  ]) {
    fs.mkdirSync(path.join(root, 'runtime', 'speech', venv, 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runtime', 'speech', venv, 'Scripts', 'python.exe'), '');
    fs.writeFileSync(path.join(root, 'runtime', 'speech', marker), '{}');
  }
};
/** A state file as an earlier Workbarn left it. */
const savedState = (state: Record<string, unknown>): void => {
  fs.mkdirSync(path.join(root, 'data', 'speech'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'speech', 'state.json'), JSON.stringify(state));
};

const service = (run = vi.fn(async () => '')): LocalSpeechService =>
  new LocalSpeechService(root, { run: run as never, spawn: fakeSpawn as never });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-speech-'));
  requests = [];
  spawned = [];
  reply = (request) =>
    request.warmup ? { ok: true, device: 'cuda' } : { ok: true, text: '你好,世界', language: 'zh', device: 'cuda' };
  fakeSpawn.mockClear();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('local speech settings', () => {
  it('defaults to the offline engine with Qwen3-ASR in Chinese and a starter vocabulary', () => {
    expect(service().status()).toMatchObject({
      engine: 'local',
      model: 'qwen3-asr-0.6b',
      language: 'zh',
      installed: false,
      installing: false,
      vocabulary: DEFAULT_SPEECH_VOCABULARY,
    });
    expect(DEFAULT_SPEECH_VOCABULARY).toContain('Claude Code');
  });
  it('moves a saved choice of the old default (turbo) to Qwen3-ASR once, and keeps other choices', () => {
    savedState({ engine: 'local', model: 'large-v3-turbo', language: 'zh' });
    expect(service().status().model).toBe('qwen3-asr-0.6b');
    // Choosing turbo again afterwards sticks.
    service().settings({ engine: 'cloud' });
    const speech = service();
    speech.settings({ model: 'large-v3-turbo' });
    expect(service().status().model).toBe('large-v3-turbo');
    savedState({ engine: 'local', model: 'small' });
    expect(service().status().model).toBe('small');
  });
  it('sets the Qwen3-ASR runtime up on its own when dictation already worked with Whisper', async () => {
    fs.mkdirSync(path.join(root, 'runtime', 'speech', 'venv', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runtime', 'speech', 'venv', 'Scripts', 'python.exe'), '');
    fs.writeFileSync(path.join(root, 'runtime', 'speech', 'installed.json'), '{}');
    savedState({ engine: 'local', model: 'large-v3-turbo' });
    const run = vi.fn(async (_command: string, args: string[]) => {
      if (args.includes('venv')) {
        fs.mkdirSync(path.join(root, 'runtime', 'speech', 'qwen-venv', 'Scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'runtime', 'speech', 'qwen-venv', 'Scripts', 'python.exe'), '');
      }
      return '';
    });
    const speech = service(run);
    expect(speech.status()).toMatchObject({ model: 'qwen3-asr-0.6b', installing: true });
    await vi.waitFor(() => expect(speech.status()).toMatchObject({ installing: false, installed: true }));
    speech.stop();
    // A cloud user is not moved and nothing is installed.
    savedState({ engine: 'cloud', model: 'large-v3-turbo' });
    expect(service(run).status()).toMatchObject({ model: 'large-v3-turbo', installing: false });
  });
  it('saves the vocabulary and rejects an oversized one', () => {
    const speech = service();
    expect(speech.settings({ vocabulary: 'Kubernetes\nPostgreSQL' }).vocabulary).toBe('Kubernetes\nPostgreSQL');
    expect(service().status().vocabulary).toBe('Kubernetes\nPostgreSQL');
    expect(() => speech.settings({ vocabulary: 'x'.repeat(4001) })).toThrow('Invalid speech vocabulary.');
    expect(() => speech.settings({ vocabulary: 3 })).toThrow('Invalid speech vocabulary.');
  });
  it('persists valid choices and rejects unknown values', () => {
    const speech = service();
    expect(speech.settings({ engine: 'cloud', model: 'small', language: 'auto' })).toMatchObject({
      engine: 'cloud',
      model: 'small',
      language: 'auto',
    });
    expect(service().status().engine).toBe('cloud');
    expect(() => speech.settings({ engine: 'other' })).toThrow('Invalid speech engine.');
    expect(() => speech.settings({ model: '../../evil' })).toThrow('Invalid speech model.');
    expect(() => speech.settings({ language: 'xx' })).toThrow('Invalid speech language.');
  });
});

describe('local transcription', () => {
  it('refuses to run before the runtime is installed', async () => {
    await expect(service().transcribe({ audio: 'AAAA' })).rejects.toThrow('STT_LOCAL_NOT_INSTALLED');
  });
  it('sends the clip to the resident worker, normalizes punctuation and removes the temp file', async () => {
    install();
    const speech = service();
    speech.settings({ model: 'large-v3-turbo' });
    const result = await speech.transcribe({
      audio: Buffer.from('fake-audio').toString('base64'),
      mimeType: 'audio/webm;codecs=opus',
    });
    expect(result).toEqual({ text: '你好，世界', language: 'zh', model: 'large-v3-turbo', device: 'cuda' });
    expect(requests[0]).toMatchObject({
      model: 'large-v3-turbo',
      language: 'zh',
      device: 'auto',
      vocabulary: DEFAULT_SPEECH_VOCABULARY,
    });
    expect(String(requests[0].path)).toMatch(/\.webm$/);
    expect(fs.existsSync(String(requests[0].path))).toBe(false);
    // The worker stays alive between clips and keeps the model loaded.
    await speech.transcribe({ audio: Buffer.from('again').toString('base64') });
    expect(fakeSpawn).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(root, 'runtime', 'speech', 'whisper_server.py'), 'utf8')).toContain(
      'faster_whisper'
    );
    speech.stop();
  });
  it('runs Qwen3-ASR in its own runtime, with the vocabulary, and writes version numbers as digits', async () => {
    install();
    reply = (request) =>
      request.warmup
        ? { ok: true, device: 'cuda' }
        : { ok: true, text: '我换了 Claude Code 二继续,GPT六点一也行', language: 'Chinese', device: 'cuda' };
    const speech = service();
    speech.settings({ vocabulary: 'Claude Code, GPT' });
    const result = await speech.transcribe({ audio: Buffer.from('clip').toString('base64') });
    expect(result).toMatchObject({ text: '我换了 Claude Code 2继续，GPT6.1也行', model: 'qwen3-asr-0.6b' });
    expect(requests[0]).toMatchObject({ model: 'qwen3-asr-0.6b', language: 'zh', vocabulary: 'Claude Code, GPT' });
    expect(fakeSpawn.mock.calls[0][0]).toBe(path.join(root, 'runtime', 'speech', 'qwen-venv', 'Scripts', 'python.exe'));
    expect(fs.readFileSync(path.join(root, 'runtime', 'speech', 'qwen_server.py'), 'utf8')).toBe(QWEN_SERVER_SCRIPT);
    // Switching to a Whisper model starts the Whisper worker instead.
    speech.settings({ model: 'large-v3-turbo' });
    await speech.transcribe({ audio: Buffer.from('clip').toString('base64') });
    expect(fakeSpawn.mock.calls[1][0]).toBe(path.join(root, 'runtime', 'speech', 'venv', 'Scripts', 'python.exe'));
    speech.stop();
  });
  it('gives the vocabulary to both workers and decodes the recorder audio for Qwen3-ASR', () => {
    expect(WHISPER_SERVER_SCRIPT).toContain('request.get("vocabulary")');
    expect(QWEN_SERVER_SCRIPT).toContain('context=" ".join(words)');
    expect(QWEN_SERVER_SCRIPT).toContain('av.AudioResampler(format="flt", layout="mono", rate=16000)');
    expect(QWEN_SERVER_SCRIPT).toContain('"qwen3-asr-0.6b": "Qwen/Qwen3-ASR-0.6B"');
  });
  it('drops low-confidence invented segments and collapses decoding loops in the worker', () => {
    // Whisper appends text the user never said when it decodes background voices after the speech;
    // the worker keeps only confident segments and squeezes "的模式的模式的模式…" loops.
    expect(WHISPER_SERVER_SCRIPT).toContain('MIN_LOGPROB = -1.0');
    expect(WHISPER_SERVER_SCRIPT).toContain('for segment in segments if trusted(segment)');
    expect(WHISPER_SERVER_SCRIPT).toContain('LOOP = re.compile(r"(.{2,8}?)\\1{4,}")');
    expect(WHISPER_SERVER_SCRIPT).toContain('LOOP.sub(r"\\1", ');
    expect(WHISPER_SERVER_SCRIPT).toMatch(/^import glob, json, os, re, site, sys$/m);
  });
  it('passes no language for automatic detection and surfaces worker errors', async () => {
    install();
    const speech = service();
    speech.settings({ language: 'auto' });
    reply = () => ({ ok: false, error: 'CUDA failed' });
    await expect(speech.transcribe({ audio: 'AAAA' })).rejects.toThrow('CUDA failed');
    expect(requests[0].language).toBeNull();
    speech.stop();
  });
  it('rejects empty and oversized clips', async () => {
    install();
    await expect(service().transcribe({ audio: '' })).rejects.toThrow('STT_EMPTY_AUDIO');
    const big = Buffer.alloc(31 * 1024 * 1024).toString('base64');
    await expect(service().transcribe({ audio: big })).rejects.toThrow('STT_FILE_TOO_LARGE');
  });
  it('fails pending requests when the worker exits', async () => {
    install();
    reply = () => null;
    const speech = service();
    const pending = speech.transcribe({ audio: 'AAAA' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    spawned[0].stderr.write('boom');
    spawned[0].exitCode = 1;
    spawned[0].emit('exit', 1);
    await expect(pending).rejects.toThrow('Speech worker exited 1');
  });
});

describe('local runtime installation', () => {
  it('creates a private venv, installs pinned packages and downloads the model', async () => {
    savedState({ engine: 'local', model: 'large-v3', defaults: 2 });
    const run = vi.fn(async (command: string, args: string[]) => {
      if (command === 'py' && args[0] === '-3.12') throw new Error('not installed');
      if (args.includes('venv')) {
        fs.mkdirSync(path.join(root, 'runtime', 'speech', 'venv', 'Scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'runtime', 'speech', 'venv', 'Scripts', 'python.exe'), '');
      }
      return '';
    });
    const speech = service(run);
    expect(speech.install().installing).toBe(true);
    await vi.waitFor(() => expect(speech.status().installing).toBe(false));
    expect(speech.status()).toMatchObject({ installed: true, device: 'cuda', error: null });
    expect(
      run.mock.calls.some(([command, args]) => command === 'py' && args[0] === '-3.11' && args.includes('venv'))
    ).toBe(true);
    const pip = run.mock.calls.find(([, args]) => args.includes('pip'))!;
    expect(pip[1]).toEqual(expect.arrayContaining(['faster-whisper>=1.1', 'av>=11,<17', 'nvidia-cudnn-cu12==9.*']));
    expect(requests.some((request) => request.warmup)).toBe(true);
    speech.stop();
  });
  it('records a failed installation without throwing', async () => {
    const run = vi.fn(async () => {
      throw new Error('no python');
    });
    const speech = service(run);
    speech.install();
    await vi.waitFor(() => expect(speech.status().installing).toBe(false));
    expect(speech.status()).toMatchObject({ installed: false });
    expect(speech.status().error).toContain('Python 3.10 or newer was not found');
  });
});

describe('Qwen3-ASR runtime installation', () => {
  it('installs PyTorch and qwen-asr into their own venv', async () => {
    const run = vi.fn(async (_command: string, args: string[]) => {
      if (args.includes('venv')) {
        fs.mkdirSync(path.join(root, 'runtime', 'speech', 'qwen-venv', 'Scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'runtime', 'speech', 'qwen-venv', 'Scripts', 'python.exe'), '');
      }
      return '';
    });
    const speech = service(run);
    speech.install();
    await vi.waitFor(() => expect(speech.status().installing).toBe(false));
    expect(speech.status()).toMatchObject({ installed: true, model: 'qwen3-asr-0.6b', error: null });
    const pips = run.mock.calls.filter(([, args]) => args.includes('pip')).map(([, args]) => args);
    expect(pips[0]).toEqual(expect.arrayContaining(['torch', '--index-url', 'https://download.pytorch.org/whl/cu128']));
    expect(pips[1]).toEqual(expect.arrayContaining(['qwen-asr>=0.0.6', 'av>=11']));
    expect(fs.existsSync(path.join(root, 'runtime', 'speech', 'installed-qwen.json'))).toBe(true);
    // The Whisper runtime is a separate install.
    expect(fs.existsSync(path.join(root, 'runtime', 'speech', 'installed.json'))).toBe(false);
    speech.stop();
  });
});

describe('vocabulary spelling', () => {
  it('fixes spacing and case of vocabulary words without touching other text', () => {
    const vocabulary = 'Workbarn' + String.fromCharCode(10) + 'Codex, Claude Code, AI';
    expect(applyVocabulary('我们这个 Work barn 的语音，Code X 的模型，用 claude code 写', vocabulary)).toBe(
      '我们这个 Workbarn 的语音，Codex 的模型，用 Claude Code 写'
    );
    // Words are matched whole: "WorkbarnX" and "codexes" stay; short words (AI) are not rewritten.
    expect(applyVocabulary('WorkbarnX codexes ai', vocabulary)).toBe('WorkbarnX codexes ai');
  });
});

describe('numbers in Qwen3-ASR transcripts', () => {
  it('writes numbers next to English words as digits and leaves Chinese numbers alone', () => {
    expect(normalizeNumbers('我换了 Claude Code 二继续')).toBe('我换了 Claude Code 2继续');
    expect(normalizeNumbers('模型用GPT六点一，默认用Opus 五点五')).toBe('模型用GPT6.1，默认用Opus 5.5');
    expect(normalizeNumbers('在三六五BC里面')).toBe('在365BC里面');
    expect(normalizeNumbers('Fable 五点二加进去')).toBe('Fable 5.2加进去');
    expect(normalizeNumbers('下午三点开会，看一下，一个 Agent')).toBe('下午三点开会，看一下，一个 Agent');
    expect(normalizeNumbers('换了 Codex 一次')).toBe('换了 Codex 一次');
  });
});

describe('Chinese punctuation', () => {
  it('uses full-width marks after Chinese characters only', () => {
    expect(normalizePunctuation('今天好,明天呢?好!', 'zh')).toBe('今天好，明天呢？好！');
    expect(normalizePunctuation('version 1,2 ok, fine', 'zh')).toBe('version 1,2 ok, fine');
    expect(normalizePunctuation('好,ok', 'en')).toBe('好,ok');
  });
});

describe('voice input is ready after a restart', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads the selected model in the background after start-up, not at the first recording', async () => {
    install();
    vi.useFakeTimers();
    const speech = service();
    speech.preloadSoon(PRELOAD_DELAY_MS);
    expect(requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(PRELOAD_DELAY_MS);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ warmup: true, model: 'qwen3-asr-0.6b' });
  });

  it('does not preload when the runtime is not installed or the cloud engine is chosen', async () => {
    vi.useFakeTimers();
    service().preloadSoon(10);
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toEqual([]);
    install();
    savedState({ engine: 'cloud', model: 'qwen3-asr-0.6b', language: 'zh', defaults: 2 });
    service().preloadSoon(10);
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toEqual([]);
  });
});

describe('a busy graphics card', () => {
  it('keeps the model on the GPU when one clip has to run on the CPU', () => {
    for (const script of [QWEN_SERVER_SCRIPT, WHISPER_SERVER_SCRIPT]) {
      expect(script).not.toContain('loaded.clear()');
      expect(script).toContain('for other in [k for k in loaded if k[0] != name]:');
    }
    // Qwen: free the cache and retry on the GPU once, then the CPU for this clip only; the CPU stand-in goes once
    // the GPU works again.
    expect(QWEN_SERVER_SCRIPT).toMatch(
      /except torch\.cuda\.OutOfMemoryError:[\s\S]*?empty_cache\(\)[\s\S]*?result = transcribe\(request\)[\s\S]*?except torch\.cuda\.OutOfMemoryError:[\s\S]*?result = transcribe\(request, force_cpu=True\)/
    );
    expect(QWEN_SERVER_SCRIPT).toContain('loaded.pop((request["model"], True), None)');
  });
});
