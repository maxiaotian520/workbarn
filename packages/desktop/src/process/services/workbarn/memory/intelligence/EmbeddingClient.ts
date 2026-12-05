import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

/** Runs ONNX outside Electron and keeps all caches and model files in platform-owned storage. */
export class EmbeddingClient {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<
    string,
    { resolve: (value: number[][]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  constructor(
    readonly root: string,
    readonly dataRoot: string
  ) {}
  available(): boolean {
    return (
      fs.existsSync(path.join(this.root, 'runtime/memory-engine/embed.mjs')) &&
      fs.existsSync(
        path.join(
          this.dataRoot,
          'knowledge/models/Xenova/paraphrase-multilingual-MiniLM-L12-v2/onnx/model_quantized.onnx'
        )
      )
    );
  }
  private start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    if (!this.available())
      throw new Error('Local embedding runtime or model is not installed. Full-text search remains available.');
    const temporary = path.join(this.dataRoot, 'knowledge/engine/temp');
    fs.mkdirSync(temporary, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEMP: temporary,
      TMP: temporary,
      HF_HOME: path.join(this.dataRoot, 'knowledge/models'),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(
      path.join(this.root, 'runtime/node.exe'),
      [path.join(this.root, 'runtime/memory-engine/embed.mjs'), this.dataRoot],
      { cwd: temporary, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try {
        const result = JSON.parse(line) as { id: string; vectors?: number[][]; error?: string };
        const request = this.pending.get(result.id);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(result.id);
        if (result.error || !result.vectors) request.reject(new Error(result.error || 'Empty embedding response.'));
        else request.resolve(result.vectors);
      } catch {
        /* Non-protocol diagnostics must never become vectors. */
      }
    });
    child.stderr.resume();
    const failed = (): void => {
      if (this.child === child) this.child = undefined;
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('Local embedding worker stopped.'));
      }
      this.pending.clear();
    };
    child.on('error', failed);
    child.on('exit', failed);
    return child;
  }
  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length || texts.length > 32) throw new Error('Embedding batch must contain 1–32 texts.');
    const child = this.start(),
      id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Local embedding timed out.'));
      }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, texts: texts.map((text) => text.slice(0, 3000)) }) + '\n');
    });
  }
  close(): void {
    this.child?.kill();
    this.child = undefined;
  }
}
