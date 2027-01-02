import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FAST_SPEECH_MODELS,
  LOCAL_SPEECH_LANGUAGES,
  LOCAL_SPEECH_MODELS,
  QWEN_SPEECH_MODELS,
  type LocalSpeechResult,
  type LocalSpeechState,
} from '@/common/platformTypes';
import { runCommand } from '../workbarn/processTools';
import { FAST_SERVER_SCRIPT } from './fastServerScript';
import { MicMuteGuard, windowsMicHelper } from './MicMuteGuard';
import { QWEN_SERVER_SCRIPT } from './qwenServerScript';
import { WHISPER_SERVER_SCRIPT } from './whisperServerScript';

// faster-whisper 1.2 passes `metadata_errors` to av.open, which newer PyAV releases removed.
const PACKAGES = ['faster-whisper>=1.1', 'av>=11,<17', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12==9.*'];
/** Qwen3-ASR runs on PyTorch; the CUDA 12.8 build also runs on the CPU when there is no NVIDIA card. */
const QWEN_TORCH = ['torch', '--index-url', 'https://download.pytorch.org/whl/cu128'];
const QWEN_PACKAGES = ['qwen-asr>=0.0.6', 'av>=11'];
/** The speech.cpp bridge only decodes audio; the recognizer itself is the pinned release below. */
const FAST_PACKAGES = ['av>=11', 'numpy'];
type Download = { url: string; sha256: string; file: string };
const FAST_ENGINE: Download = {
  url: 'https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.0/speech-0.20.0-windows-x64-vulkan.zip',
  sha256: 'cf375bfb105aa46ec982c041cd03826d7ff8aff98e31d2cc5cb103bafa3f30c2',
  file: 'speech-0.20.0-windows-x64-vulkan.zip',
};
const FAST_MODELS: Record<string, Download> = {
  'qwen3-asr-1.7b-q8': {
    url: 'https://huggingface.co/sakasegawa/Qwen3-ASR-1.7B-GGUF/resolve/0403ffb5f8dd48f1e8b8dfc21544a9f4ae98dee5/Qwen3-ASR-1.7B-Q8_0.gguf',
    sha256: '5f219b78a1d9c3b9e97da27708b36f8a0bc1bfc1650b541c0a6dbaf87c9a62d0',
    file: 'Qwen3-ASR-1.7B-Q8_0.gguf',
  },
  'qwen3-asr-0.6b-q8': {
    url: 'https://huggingface.co/sakasegawa/Qwen3-ASR-0.6B-GGUF/resolve/e6744a19008a6296a361d58868077101e85d210b/Qwen3-ASR-0.6B-Q8_0.gguf',
    sha256: '416e10c15b4a3d9002bd337d18fc450233fdf68502b6e10d1379d2789838afd0',
    file: 'Qwen3-ASR-0.6B-Q8_0.gguf',
  },
};
const DEFAULT_MODEL = 'qwen3-asr-1.7b-q8';
/** Takes over while the default is not set up yet, and for a clip speech.cpp fails on. */
const FALLBACK_MODEL = 'qwen3-asr-0.6b';
/** Words the recognizers otherwise mishear (heard as "Cloud Code", "Germini", "Personalize"…). */
export const DEFAULT_SPEECH_VOCABULARY = [
  'Workbarn',
  'Claude Code',
  'Codex',
  'Gemini',
  'Agent',
  'Effort',
  'Opus',
  'Sonnet',
  'Haiku',
  'Fable',
  'MCP',
  'Qwen',
  'Whisper',
  'GPT',
].join('\n');
const MAX_VOCABULARY = 4000;

/** The three runtimes: each its own venv, install marker and resident worker script. */
type Family = 'whisper' | 'qwen' | 'fast';
const familyOf = (model: string): Family =>
  FAST_SPEECH_MODELS.includes(model) ? 'fast' : QWEN_SPEECH_MODELS.includes(model) ? 'qwen' : 'whisper';
const RUNTIMES: Record<Family, { venv: string; marker: string; script: string; source: string }> = {
  whisper: { venv: 'venv', marker: 'installed.json', script: 'whisper_server.py', source: WHISPER_SERVER_SCRIPT },
  qwen: { venv: 'qwen-venv', marker: 'installed-qwen.json', script: 'qwen_server.py', source: QWEN_SERVER_SCRIPT },
  fast: { venv: 'fast-venv', marker: 'installed-fast.json', script: 'fast_server.py', source: FAST_SERVER_SCRIPT },
};

const CJK_DIGITS: Record<string, string> = {
  零: '0',
  〇: '0',
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
  点: '.',
};
/** A measure word after a number ("一个", "一下", "三次") keeps it in Chinese. */
const MEASURE = '个下次些位种条件只张份把天年月周遍样段句';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Spells the vocabulary's English words exactly as written when the recognizer only got the spacing or case
 * wrong ("Work barn" → "Workbarn", "Code X" → "Codex", "claude code" → "Claude Code").
 */
export function applyVocabulary(text: string, vocabulary: string): string {
  const words = vocabulary
    .split(/[\n,，、;；]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 3 && /^[\x20-\x7e]+$/.test(word) && /[A-Za-z]/.test(word));
  let result = text;
  for (const word of words.toSorted((a, b) => b.length - a.length)) {
    const letters = [...word.replace(/\s+/g, '')].map(escapeRegExp).join('\\s?');
    result = result.replace(new RegExp(`(?<![A-Za-z0-9])${letters}(?![A-Za-z0-9])`, 'gi'), word);
  }
  return result;
}

/**
 * Qwen3-ASR writes numbers next to English words in Chinese characters ("Claude Code 二", "GPT六点一",
 * "Fable 五点二"). Those are version numbers and names, so they become digits; numbers inside Chinese text
 * ("三点开会", "一个", "看一下") stay as spoken.
 */
export function normalizeNumbers(text: string): string {
  return text.replace(
    /([A-Za-z0-9][\s-]?)?([零〇一二三四五六七八九]+(?:点[零〇一二三四五六七八九]+)?)(?=([\s-]?[A-Za-z0-9])|(.)|$)/g,
    (match: string, before: string | undefined, run: string, after: string | undefined, next: string | undefined) => {
      const byLatin = Boolean(before) || Boolean(after);
      if (!byLatin || (next !== undefined && MEASURE.includes(next))) return match;
      return (before ?? '') + [...run].map((char) => CJK_DIGITS[char] ?? char).join('');
    }
  );
}
const PYTHON_VERSIONS = ['-3.12', '-3.11', '-3.10', '-3'];
const MAX_AUDIO_BYTES = 30 * 1024 * 1024;
const IDLE_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
/** speech.cpp answers a minute of speech in about 2 s; past this it hangs and the fallback takes the clip. */
const FAST_TIMEOUT_MS = 45 * 1000;
/**
 * Below this much free memory the older engine (about 5.4 GB) would push the PC towards its 3.1 GB red line, and a lack
 * of memory is the likely reason speech.cpp failed: it gets a second try after a short wait before the older one loads.
 */
const ROOM_FOR_FALLBACK_BYTES = 8.5 * 1024 ** 3;
export const FAST_RETRY_DELAY_MS = 3000;
const EXTENSIONS: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
};

/** Whisper often emits ASCII punctuation in Chinese; use full-width marks next to CJK text. */
export function normalizePunctuation(text: string, language: string): string {
  if (language !== 'zh') return text;
  const marks: Record<string, string> = { ',': '，', '?': '？', '!': '！', ':': '：', ';': '；' };
  return text.replace(/([㐀-鿿])([,?!:;])(?!\d)/g, (_match, char: string, mark: string) => char + marks[mark]);
}

type Saved = Pick<LocalSpeechState, 'engine' | 'model' | 'language' | 'device' | 'vocabulary'> & {
  error?: string | null;
  /** 2 = the default moved from large-v3-turbo to Qwen3-ASR (2026-11-16); 3 = to speech.cpp (2026-12-21). */
  defaults?: number;
};
type Pending = {
  /** The worker the request was sent to: only its own exit fails the request. */
  server: ChildProcessWithoutNullStreams;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};
type Deps = { run: typeof runCommand; spawn: typeof spawn; freeMemory: () => number };

/**
 * Offline dictation with Qwen3-ASR on speech.cpp (default) or PyTorch, or faster-whisper. Each runtime is its own venv under `runtime/speech`
 * (never the system Python); models live in `data/speech/models`; audio never leaves this PC.
 */
/** Delay after start-up before the speech model is loaded in the background (start-up work goes first). */
export const PRELOAD_DELAY_MS = 20_000;

export class LocalSpeechService {
  readonly home: string;
  readonly dataDir: string;
  private readonly stateFile: string;
  private installing: Promise<void> | null = null;
  private progress: LocalSpeechState['progress'] = '';
  private server: ChildProcessWithoutNullStreams | null = null;
  private serverFamily: Family | null = null;
  private pending = new Map<string, Pending>();
  private idle: NodeJS.Timeout | null = null;
  private readonly deps: Deps;
  /** Lifts the Windows microphone mute while Workbarn records and puts it back afterwards. */
  readonly mic: MicMuteGuard;
  constructor(root: string, deps: Partial<Deps> = {}) {
    this.home = path.join(root, 'runtime', 'speech');
    this.dataDir = path.join(root, 'data', 'speech');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.deps = { run: runCommand, spawn, freeMemory: os.freemem, ...deps };
    this.mic = new MicMuteGuard(
      path.join(this.dataDir, 'mic-unmuted.json'),
      process.platform === 'win32' ? windowsMicHelper(this.home) : null
    );
    this.upgradeDefaults();
  }
  /** The selected model's runtime. */
  private get family(): Family {
    return familyOf(this.saved().model);
  }
  /** The model that answers now: the selected one, or the fallback while speech.cpp is still being set up. */
  private activeModel(): string {
    const { model } = this.saved();
    return !this.installed(familyOf(model), model) && this.canFallBack(model) ? FALLBACK_MODEL : model;
  }
  private canFallBack(model: string): boolean {
    return familyOf(model) === 'fast' && this.installed('qwen');
  }
  /** speech.cpp and its model files. */
  private get engineDir(): string {
    return path.join(this.home, 'speech-cpp');
  }
  private get fastModels(): string {
    return path.join(this.dataDir, 'models', 'gguf');
  }
  get python(): string {
    return this.pythonOf(this.family);
  }
  private pythonOf(family: Family): string {
    return path.join(this.home, RUNTIMES[family].venv, 'Scripts', 'python.exe');
  }
  private markerOf(family: Family): string {
    return path.join(this.home, RUNTIMES[family].marker);
  }
  private installed(family: Family, model?: string): boolean {
    if (!fs.existsSync(this.pythonOf(family)) || !fs.existsSync(this.markerOf(family))) return false;
    if (family !== 'fast' || !model) return true;
    return (
      fs.existsSync(path.join(this.engineDir, 'speech.exe')) &&
      fs.existsSync(path.join(this.fastModels, FAST_MODELS[model].file))
    );
  }
  /**
   * The default model moved twice (turbo → Qwen3-ASR → Qwen3-ASR on speech.cpp): a saved choice of an old default
   * follows once; any other model the user picked stays.
   */
  private upgradeDefaults(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<Saved>;
      const seen = raw.defaults ?? 0;
      if (seen >= 3) return;
      const old = raw.model === FALLBACK_MODEL || (seen < 2 && raw.model === 'large-v3-turbo');
      const moved = old && raw.engine !== 'cloud';
      this.save({ defaults: 3, ...(moved ? { model: DEFAULT_MODEL } : {}) });
      // Dictation worked before the move: set the new runtime up right away instead of asking for an install.
      const worked = this.installed('whisper') || this.installed('qwen');
      if (moved && worked && !this.installed('fast', DEFAULT_MODEL)) this.install();
    } catch {
      /* An unreadable state file keeps the defaults. */
    }
  }
  private saved(): Saved {
    let value: Partial<Saved> = {};
    try {
      value = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<Saved>;
    } catch {
      /* Defaults on first use. */
    }
    return {
      engine: value.engine === 'cloud' ? 'cloud' : 'local',
      model: (LOCAL_SPEECH_MODELS as readonly string[]).includes(value.model || '') ? value.model! : DEFAULT_MODEL,
      language: (LOCAL_SPEECH_LANGUAGES as readonly string[]).includes(value.language || '') ? value.language! : 'zh',
      device: value.device === 'cuda' || value.device === 'cpu' ? value.device : null,
      vocabulary: typeof value.vocabulary === 'string' ? value.vocabulary : DEFAULT_SPEECH_VOCABULARY,
      error: value.error ?? null,
      defaults: value.defaults,
    };
  }
  private save(change: Partial<Saved>): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const next = { ...this.saved(), ...change };
    const temporary = this.stateFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2));
    fs.renameSync(temporary, this.stateFile);
  }
  status(): LocalSpeechState {
    const saved = this.saved();
    return {
      engine: saved.engine,
      model: saved.model,
      language: saved.language,
      device: saved.device,
      installed: this.installed(familyOf(this.activeModel()), this.activeModel()),
      installing: Boolean(this.installing),
      progress: this.progress,
      error: saved.error ?? null,
      vocabulary: saved.vocabulary,
    };
  }
  settings(payload: Record<string, unknown>): LocalSpeechState {
    const change: Partial<Saved> = {};
    if (payload.engine !== undefined) {
      if (payload.engine !== 'local' && payload.engine !== 'cloud') throw new Error('Invalid speech engine.');
      change.engine = payload.engine;
    }
    if (payload.model !== undefined) {
      if (!(LOCAL_SPEECH_MODELS as readonly unknown[]).includes(payload.model))
        throw new Error('Invalid speech model.');
      change.model = payload.model as Saved['model'];
    }
    if (payload.language !== undefined) {
      if (!(LOCAL_SPEECH_LANGUAGES as readonly unknown[]).includes(payload.language))
        throw new Error('Invalid speech language.');
      change.language = payload.language as Saved['language'];
    }
    if (payload.vocabulary !== undefined) {
      if (typeof payload.vocabulary !== 'string' || payload.vocabulary.length > MAX_VOCABULARY)
        throw new Error('Invalid speech vocabulary.');
      change.vocabulary = payload.vocabulary;
    }
    this.save(change);
    // A different model is loaded lazily by a fresh worker; a runtime not set up yet is installed now.
    if (change.model) {
      this.stop();
      if (!this.installed(familyOf(change.model), change.model) && this.saved().engine === 'local') this.install();
    }
    return this.status();
  }
  /** Start (or join) the one-time runtime + model installation in the background. */
  install(): LocalSpeechState {
    // Failures are recorded in the state file and shown in settings.
    this.installing ||= this.performInstall()
      .catch((): undefined => undefined)
      .finally(() => {
        this.installing = null;
      });
    return this.status();
  }
  private async performInstall(): Promise<void> {
    const log = path.join(this.dataDir, 'install.log');
    const { model } = this.saved();
    const family = familyOf(model);
    const python = this.pythonOf(family);
    fs.mkdirSync(this.home, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.save({ error: null });
    try {
      if (!fs.existsSync(python)) {
        this.progress = 'environment';
        const base = await this.basePython();
        await this.deps.run('py', [base, '-m', 'venv', path.join(this.home, RUNTIMES[family].venv)], this.home, {
          timeout: 5 * 60 * 1000,
          log,
        });
      }
      this.progress = 'packages';
      const pip = ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade'];
      const steps =
        family === 'qwen'
          ? [
              [...pip, ...QWEN_TORCH],
              [...pip, ...QWEN_PACKAGES],
            ]
          : [[...pip, ...(family === 'fast' ? FAST_PACKAGES : PACKAGES)]];
      for (const args of steps)
        await this.deps.run(python, args, this.home, { timeout: 60 * 60 * 1000, log, env: this.environment() });
      if (family === 'fast') await this.installEngine(log);
      this.writeScript(family);
      this.progress = 'model';
      if (family === 'fast') await this.download(FAST_MODELS[model], this.fastModels, log);
      fs.rmSync(this.markerOf(family), { force: true });
      const warm = await this.request({ warmup: true }, model, 60 * 60 * 1000);
      fs.writeFileSync(
        this.markerOf(family),
        JSON.stringify({
          packages: { whisper: PACKAGES, qwen: QWEN_PACKAGES, fast: [...FAST_PACKAGES, FAST_ENGINE.file] }[family],
          at: new Date().toISOString(),
        })
      );
      this.save({ device: warm.device === 'cuda' ? 'cuda' : 'cpu', error: null });
      this.progress = '';
    } catch (error) {
      this.progress = '';
      this.save({ error: ((error as Error).message || String(error)).slice(0, 500) });
      throw error;
    }
  }
  /** Unpacks the pinned speech.cpp release next to the other runtimes. */
  private async installEngine(log: string): Promise<void> {
    if (fs.existsSync(path.join(this.engineDir, 'speech.exe'))) return;
    const archive = await this.download(FAST_ENGINE, this.home, log);
    const staging = this.engineDir + '.new';
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    // Windows' own tar reads zip files; the one of Git for Windows, often first on PATH, does not.
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await this.deps.run(tar, ['-xf', archive, '-C', staging], this.home, { timeout: 5 * 60 * 1000, log });
    fs.renameSync(staging, this.engineDir);
    fs.rmSync(archive, { force: true });
  }
  /** Fetches a pinned file once: resumes a broken download and keeps only one with the expected SHA-256. */
  private async download(item: Download, directory: string, log: string): Promise<string> {
    const target = path.join(directory, item.file);
    if (fs.existsSync(target)) return target;
    fs.mkdirSync(directory, { recursive: true });
    const partial = target + '.part';
    let failure: unknown;
    try {
      await this.deps.run(
        'curl.exe',
        ['--fail', '--location', '--silent', '--show-error', '--retry', '5', '-C', '-', '-o', partial, item.url],
        this.home,
        { timeout: 2 * 60 * 60 * 1000, log }
      );
    } catch (error) {
      // Also raised when an earlier run already fetched everything (nothing left to resume): the hash decides.
      failure = error;
    }
    if (failure && !fs.existsSync(partial)) throw failure;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(partial)) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== item.sha256) {
      // An interrupted download stays, to be resumed by the next try.
      if (failure) throw failure;
      fs.rmSync(partial, { force: true });
      throw new Error('The downloaded file ' + item.file + ' is damaged. Try again.');
    }
    fs.renameSync(partial, target);
    return target;
  }
  private async basePython(): Promise<string> {
    for (const version of PYTHON_VERSIONS) {
      try {
        await this.deps.run('py', [version, '--version'], this.home, { timeout: 30000 });
        return version;
      } catch {
        /* Try the next interpreter. */
      }
    }
    throw new Error('Python 3.10 or newer was not found. Install Python from python.org and retry.');
  }
  private environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
    return env;
  }
  private writeScript(family: Family): string {
    const { script: name, source } = RUNTIMES[family];
    const script = path.join(this.home, name);
    if (!fs.existsSync(script) || fs.readFileSync(script, 'utf8') !== source) fs.writeFileSync(script, source);
    return script;
  }
  /**
   * Loads the selected local model in the background shortly after start-up, so the first recording after a restart
   * does not wait for it (a cold load took 20 s or more). Only for the local engine with its model installed.
   */
  preloadSoon(delayMs = PRELOAD_DELAY_MS): void {
    const timer = setTimeout(() => {
      const state = this.status();
      if (state.engine !== 'local' || !state.installed || state.installing) return;
      this.warmup();
    }, delayMs);
    timer.unref?.();
  }
  /** Load the model ahead of time (e.g. when recording starts) so the first transcript is fast. */
  warmup(): { ok: boolean } {
    if (!this.status().installed) return { ok: false };
    const model = this.activeModel();
    void this.request({ warmup: true }, model).catch((error: unknown) => this.logFailure('warm-up', model, error));
    return { ok: true };
  }
  /** Transcribe one recorded clip (base64) with the selected local model. */
  async transcribe(payload: Record<string, unknown>): Promise<LocalSpeechResult> {
    if (!this.status().installed) throw new Error('STT_LOCAL_NOT_INSTALLED');
    const audio = typeof payload.audio === 'string' ? Buffer.from(payload.audio, 'base64') : null;
    if (!audio?.length) throw new Error('STT_EMPTY_AUDIO');
    if (audio.length > MAX_AUDIO_BYTES) throw new Error('STT_FILE_TOO_LARGE');
    const mime = String(payload.mimeType || 'audio/webm')
      .split(';')[0]
      .trim();
    const directory = path.join(this.dataDir, 'tmp');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, randomUUID() + '.' + (EXTENSIONS[mime] || 'webm'));
    fs.writeFileSync(file, audio);
    try {
      const { language, vocabulary } = this.saved();
      let model = this.activeModel();
      const body = { path: file, language: language === 'auto' ? null : language, vocabulary };
      let result: Record<string, unknown>;
      try {
        result = await this.requestWithRetry(body, model);
      } catch (error) {
        // speech.cpp failed or hangs (a driver crash, no graphics memory): this clip goes to the older engine.
        if (!this.canFallBack(model)) throw error;
        model = FALLBACK_MODEL;
        console.warn('[Workbarn] Speech: this clip goes to', model);
        result = await this.request(body, model);
      }
      if (result.device === 'cuda' || result.device === 'cpu') this.save({ device: result.device });
      const raw = String(result.text || '');
      const text = applyVocabulary(familyOf(model) === 'whisper' ? raw : normalizeNumbers(raw), vocabulary);
      return {
        text: normalizePunctuation(text, language),
        language: typeof result.language === 'string' ? result.language : undefined,
        model,
        device: typeof result.device === 'string' ? result.device : undefined,
      };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  /** One request; speech.cpp gets a second try in a fresh worker when memory is too short for the older engine. */
  private async requestWithRetry(body: Record<string, unknown>, model: string): Promise<Record<string, unknown>> {
    try {
      return await this.request(body, model);
    } catch (error) {
      this.logFailure('clip', model, error);
      if (!this.canFallBack(model) || this.deps.freeMemory() >= ROOM_FOR_FALLBACK_BYTES) throw error;
    }
    this.stop();
    await new Promise((resolve) => setTimeout(resolve, FAST_RETRY_DELAY_MS));
    try {
      return await this.request(body, model);
    } catch (error) {
      this.logFailure('second try', model, error);
      throw error;
    }
  }
  /** Why an engine failed, with the free memory at that moment; never any recognized text. */
  private logFailure(step: string, model: string, error: unknown): void {
    const free = (this.deps.freeMemory() / 1024 ** 3).toFixed(1);
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[Workbarn] Speech ${step} failed on ${model} (${free} GB memory free): ${reason}`);
  }
  private request(
    body: Record<string, unknown>,
    model: string,
    timeout = familyOf(model) === 'fast' ? FAST_TIMEOUT_MS : REQUEST_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    const server = this.ensureServer(familyOf(model));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('STT_LOCAL_TIMEOUT'));
      }, timeout);
      this.pending.set(id, {
        server,
        timer,
        resolve: (value) => (value.ok ? resolve(value) : reject(new Error(String(value.error || 'STT_LOCAL_FAILED')))),
        reject,
      });
      server.stdin.write(JSON.stringify({ id, model, device: 'auto', ...body }) + '\n');
      this.touch();
    });
  }
  private ensureServer(family: Family): ChildProcessWithoutNullStreams {
    if (this.server && this.server.exitCode === null && this.serverFamily === family) return this.server;
    this.stop();
    const models = path.join(this.dataDir, 'models');
    fs.mkdirSync(models, { recursive: true });
    const places = family === 'fast' ? [this.engineDir, this.fastModels] : [models];
    const child = this.deps.spawn(this.pythonOf(family), ['-u', this.writeScript(family), ...places], {
      cwd: this.home,
      env: this.environment(),
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.server = child;
    this.serverFamily = family;
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          const value = JSON.parse(line) as Record<string, unknown>;
          const entry = this.pending.get(String(value.id));
          if (!entry) continue;
          clearTimeout(entry.timer);
          this.pending.delete(String(value.id));
          entry.resolve(value);
        } catch {
          /* Ignore non-protocol output. */
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    const fail = (error: Error): void => {
      if (this.server === child) this.server = null;
      for (const [id, entry] of this.pending) {
        // A replaced worker may exit late, when the next one already has requests of its own.
        if (entry.server !== child) continue;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(error);
      }
    };
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error('Speech worker exited ' + code + ': ' + stderr.trim().slice(-500))));
    return child;
  }
  /** The model stays loaded while dictation is in use and is released after ten idle minutes. */
  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref();
  }
  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const server = this.server;
    this.server = null;
    if (server && server.exitCode === null) server.kill();
  }
}
