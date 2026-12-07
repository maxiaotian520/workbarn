import path from 'node:path';
import readline from 'node:readline';
import { env, pipeline } from '@huggingface/transformers';
const data = process.argv[2];
if (!data || !path.isAbsolute(data)) throw new Error('Absolute data root required');
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = path.join(data, 'knowledge/models') + path.sep;
env.cacheDir = path.join(data, 'knowledge/engine/cache');
env.backends.onnx.wasm.numThreads = 1;
const extractor = await pipeline('feature-extraction', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', {
  dtype: 'q8',
  device: 'cpu',
  local_files_only: true,
});
for await (const line of readline.createInterface({ input: process.stdin })) {
  let request;
  try {
    request = JSON.parse(line);
    if (!Array.isArray(request.texts) || request.texts.length > 32) throw new Error('Invalid embedding batch');
    const output = await extractor(request.texts, {
      pooling: 'mean',
      normalize: true,
      truncation: true,
      max_length: 256,
    });
    process.stdout.write(JSON.stringify({ id: request.id, vectors: output.tolist() }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ id: request?.id, error: error.message }) + '\n');
  }
}
