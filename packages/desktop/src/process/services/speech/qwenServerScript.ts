/**
 * Resident Qwen3-ASR worker, the same JSON-lines protocol as the Whisper worker:
 * `{id, path, model, language?, vocabulary?, warmup?}` → `{id, ok, text?, language?, device?, error?}`.
 * Audio is decoded with PyAV (the recorder sends WebM/Opus) to 16 kHz mono. The vocabulary goes in as Qwen3-ASR's
 * `context` (a plain word list, the format the model is trained on). CUDA fp16 first, CPU float32 as fallback.
 * Written to `runtime/speech/qwen_server.py` so the packaged app needs no extra resources.
 */
export const QWEN_SERVER_SCRIPT = String.raw`import json, os, re, sys

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")

import av
import numpy as np
import torch
from qwen_asr import Qwen3ASRModel

MODELS = sys.argv[1]
os.environ["HF_HOME"] = os.path.join(MODELS, "hf")
REPOS = {"qwen3-asr-0.6b": "Qwen/Qwen3-ASR-0.6B"}
LANGUAGES = {"zh": "Chinese", "en": "English"}
# A 2-8 character chunk repeated 5+ times in a row is a decoding loop, not speech.
LOOP = re.compile(r"(.{2,8}?)\1{4,}")
loaded = {}


def load(name, force_cpu=False):
    key = (name, force_cpu)
    if key in loaded:
        return loaded[key]
    # Another model replaces what is loaded; a CPU stand-in for the same model leaves its GPU copy in place.
    for other in [k for k in loaded if k[0] != name]:
        del loaded[other]
    repo = REPOS[name]
    if not force_cpu and torch.cuda.is_available():
        try:
            model = Qwen3ASRModel.from_pretrained(
                repo, dtype=torch.float16, device_map="cuda:0", attn_implementation="sdpa",
                max_inference_batch_size=1, max_new_tokens=2048,
            )
            loaded[key] = (model, "cuda")
            return loaded[key]
        except Exception:
            torch.cuda.empty_cache()
    model = Qwen3ASRModel.from_pretrained(
        repo, dtype=torch.float32, device_map="cpu", max_inference_batch_size=1, max_new_tokens=2048
    )
    loaded[key] = (model, "cpu")
    return loaded[key]


def decode(path):
    """Any container the recorder sends (WebM/Opus, Ogg, M4A, WAV) as 16 kHz mono float32."""
    chunks = []
    with av.open(path) as container:
        resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    return np.concatenate(chunks).astype(np.float32) if chunks else np.zeros(0, dtype=np.float32)


def transcribe(request, force_cpu=False):
    model, device = load(request["model"], force_cpu)
    if not force_cpu and device == "cuda":
        # The GPU works again: drop a CPU stand-in kept from an earlier busy moment.
        loaded.pop((request["model"], True), None)
    if request.get("warmup"):
        return {"ok": True, "device": device}
    audio = decode(request["path"])
    if audio.size < 1600:
        return {"ok": True, "text": "", "device": device}
    words = [w.strip() for w in re.split(r"[\n,，、;；]+", request.get("vocabulary") or "") if w.strip()]
    result = model.transcribe(
        (audio, 16000), language=LANGUAGES.get(request.get("language") or ""), context=" ".join(words)
    )[0]
    text = LOOP.sub(r"\1", (result.text or "").strip())
    return {"ok": True, "text": text, "language": result.language, "device": device}


for line in sys.stdin:
    if not line.strip():
        continue
    request = json.loads(line)
    try:
        try:
            result = transcribe(request)
        except torch.cuda.OutOfMemoryError:
            # The graphics card is busy (games, other models): free its cache and try once more, then finish this
            # clip on the CPU. The model stays on the GPU for the next clip instead of being loaded again.
            torch.cuda.empty_cache()
            try:
                result = transcribe(request)
            except torch.cuda.OutOfMemoryError:
                torch.cuda.empty_cache()
                result = transcribe(request, force_cpu=True)
    except Exception as error:
        result = {"ok": False, "error": str(error)[:500]}
    result["id"] = request.get("id")
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
`;
