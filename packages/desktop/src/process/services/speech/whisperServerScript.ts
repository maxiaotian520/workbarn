/**
 * Resident faster-whisper worker. Reads one JSON request per stdin line and answers one JSON line:
 * `{id, path, model, language?, vocabulary?, device?, warmup?}` → `{id, ok, text?, language?, device?, error?}`.
 * The model stays loaded between requests; CUDA (fp16) is tried first with a CPU int8 fallback.
 * Written to `runtime/speech/whisper_server.py` so the packaged app needs no extra resources.
 */
export const WHISPER_SERVER_SCRIPT = String.raw`import glob, json, os, re, site, sys

# pip's nvidia-* wheels ship cuBLAS/cuDNN DLLs; make them visible before CTranslate2 loads.
for base in site.getsitepackages():
    for directory in glob.glob(os.path.join(base, "nvidia", "*", "bin")):
        os.add_dll_directory(directory)
        os.environ["PATH"] = directory + os.pathsep + os.environ.get("PATH", "")

from faster_whisper import WhisperModel

MODELS = sys.argv[1]
PROMPTS = {"zh": "以下是普通话的句子，使用简体中文和标点。"}
loaded = {}
# Whisper invents text when it decodes background voices or noise, conditioned on what was said before
# (it appends sentences the user never spoke). Real speech decodes at avg_logprob about -0.1 to -0.3;
# invented segments come out far below -1.0, Whisper's own low-confidence threshold.
MIN_LOGPROB = -1.0
MAX_COMPRESSION = 2.4
# A 2-8 character chunk repeated 5+ times in a row is a decoding loop ("的模式的模式的模式…"), not speech.
LOOP = re.compile(r"(.{2,8}?)\1{4,}")


def trusted(segment):
    return segment.avg_logprob >= MIN_LOGPROB and segment.compression_ratio <= MAX_COMPRESSION


def load(name, device, force_cpu=False):
    key = (name, "cpu" if force_cpu else device)
    if key in loaded:
        return loaded[key]
    # Another model replaces what is loaded; a CPU stand-in for the same model leaves its GPU copy in place.
    for other in [k for k in loaded if k[0] != name]:
        del loaded[other]
    if not force_cpu and device in ("auto", "cuda"):
        try:
            loaded[key] = (WhisperModel(name, device="cuda", compute_type="float16", download_root=MODELS), "cuda")
            return loaded[key]
        except Exception:
            if device == "cuda":
                raise
    loaded[key] = (WhisperModel(name, device="cpu", compute_type="int8", download_root=MODELS), "cpu")
    return loaded[key]


def transcribe(request, force_cpu=False):
    model, device = load(request["model"], request.get("device", "auto"), force_cpu)
    if request.get("warmup"):
        return {"ok": True, "device": device}
    language = request.get("language") or None
    # The user's vocabulary (product names, people, projects) in the prompt: Whisper then spells them as written.
    words = [w.strip() for w in re.split(r"[\n,，、;；]+", request.get("vocabulary") or "") if w.strip()]
    prompt = PROMPTS.get(language or "", "")
    if words:
        prompt = (prompt + " " + ("常用词：" if language == "zh" else "Vocabulary: ") + ", ".join(words) + "。").strip()
    segments, info = model.transcribe(
        request["path"], language=language, initial_prompt=prompt or None, vad_filter=True, beam_size=5
    )
    text = LOOP.sub(r"\1", "".join(segment.text for segment in segments if trusted(segment)).strip())
    return {"ok": True, "text": text, "language": info.language, "device": device}


for line in sys.stdin:
    if not line.strip():
        continue
    request = json.loads(line)
    try:
        try:
            result = transcribe(request)
        except Exception:
            # CUDA libraries load lazily; a GPU failure during decoding falls back to the CPU once.
            if request.get("device", "auto") != "auto":
                raise
            result = transcribe(request, force_cpu=True)
    except Exception as error:
        result = {"ok": False, "error": str(error)[:500]}
    result["id"] = request.get("id")
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
`;
