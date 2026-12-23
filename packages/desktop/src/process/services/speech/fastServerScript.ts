/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/**
 * Resident bridge to speech.cpp, the same JSON-lines protocol as the other two workers:
 * `{id, path, model, language?, vocabulary?, warmup?}` → `{id, ok, text?, language?, device?, error?}`.
 * It decodes the recorder's audio with PyAV and hands it to `speech.exe worker`, which runs Qwen3-ASR on the graphics
 * card through Vulkan. Written to `runtime/speech/fast_server.py` so the packaged app needs no extra resources.
 */
export const FAST_SERVER_SCRIPT = String.raw`import atexit, base64, json, os, re, subprocess, sys

import av
import numpy as np

HOME = sys.argv[1]
MODELS = sys.argv[2]
FILES = {
    "qwen3-asr-0.6b-q8": "Qwen3-ASR-0.6B-Q8_0.gguf",
    "qwen3-asr-1.7b-q8": "Qwen3-ASR-1.7B-Q8_0.gguf",
}
LOOP = re.compile(r"(.{2,8}?)\1{4,}")
EXE = os.path.join(HOME, "speech.exe")
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
CHUNK = 16000 * 10


def pick_device(model):
    """A discrete card by name (the engine's own default is the first one, on most laptops the integrated GPU); the
    integrated GPU when the model does not fit into the memory the discrete card has left."""
    need = os.path.getsize(os.path.join(MODELS, FILES[model])) * 1.3
    out = subprocess.run([EXE, "devices", "--json"], capture_output=True, creationflags=FLAGS, timeout=60).stdout
    devices = json.loads(out)["devices"]
    for kind in ("gpu", "igpu"):
        found = [d for d in devices if d["kind"] == kind and d.get("memory_free", need) >= need]
        if found:
            return max(found, key=lambda d: d.get("memory_free", 0))["name"], "cuda"
    return "cpu", "cpu"


class Engine:
    def __init__(self, model):
        self.model = model
        name, self.device = pick_device(model)
        self.process = subprocess.Popen(
            [EXE, "worker", os.path.join(MODELS, FILES[model]), "--device", name],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=FLAGS,
        )
        self.count = 0
        first = self.read()
        if first["type"] != "ready":
            raise RuntimeError(str(first.get("error") or first)[:400])
        # The first real clip compiles the graphics programs (15 s once per driver): do it before the user speaks.
        self.recognize(np.random.default_rng(0).integers(-300, 300, 16000 * 12).astype("<i2"), "zh", "")

    def read(self):
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError("speech engine exited %s" % self.process.poll())
        return json.loads(line)

    def send(self, value):
        self.process.stdin.write((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8"))

    def recognize(self, samples, language, prompt):
        self.count += 1
        id = str(self.count)
        for seq, start in enumerate(range(0, len(samples), CHUNK)):
            pcm = base64.b64encode(samples[start:start + CHUNK].tobytes()).decode("ascii")
            self.send({"type": "chunk", "id": id, "seq": seq, "pcm": pcm})
        request = {"type": "transcribe", "id": id, "sample_rate": 16000, "prompt": prompt}
        if language:
            request["language"] = language
        self.send(request)
        self.process.stdin.flush()
        while True:
            message = self.read()
            if message.get("id") != id or message["type"] == "progress":
                continue
            if message["type"] != "end":
                raise RuntimeError(str(message.get("error") or message)[:400])
            return message

    def close(self):
        if self.process.poll() is None:
            self.process.kill()


engine = None
atexit.register(lambda: engine and engine.close())


def load(model):
    global engine
    if engine and (engine.model != model or engine.process.poll() is not None):
        engine.close()
        engine = None
    if not engine:
        engine = Engine(model)
    return engine


def decode(path):
    chunks = []
    with av.open(path) as container:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    return np.concatenate(chunks).astype("<i2") if chunks else np.zeros(0, dtype="<i2")


def echoes(text, words):
    """Without speech the model may recite the vocabulary it was given: nothing but its words, five or more."""
    squeeze = lambda value: re.sub(r"[\W_]+", "", value).lower()
    rest, found = squeeze(text), 0
    for word in sorted({squeeze(w) for w in words} - {""}, key=len, reverse=True):
        rest, times = re.subn(re.escape(word), " ", rest)
        found += times
    return found >= 5 and len(rest.replace(" ", "")) <= 4


def transcribe(request):
    current = load(request["model"])
    if request.get("warmup"):
        return {"ok": True, "device": current.device}
    audio = decode(request["path"])
    if audio.size < 1600:
        return {"ok": True, "text": "", "device": current.device}
    words = [w.strip() for w in re.split(r"[\n,，、;；]+", request.get("vocabulary") or "") if w.strip()]
    result = current.recognize(audio, request.get("language") or "", " ".join(words))
    text = LOOP.sub(r"\1", (result.get("text") or "").strip())
    if echoes(text, words):
        text = ""
    languages = result.get("languages") or []
    return {
        "ok": True, "text": text,
        "language": languages[0] if languages else None, "device": current.device,
    }


for line in sys.stdin:
    if not line.strip():
        continue
    request = json.loads(line)
    try:
        try:
            result = transcribe(request)
        except Exception:
            # A crashed engine is started again once for the same clip.
            if engine:
                engine.close()
                engine = None
            result = transcribe(request)
    except Exception as error:
        result = {"ok": False, "error": str(error)[:500]}
    result["id"] = request.get("id")
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
`;
