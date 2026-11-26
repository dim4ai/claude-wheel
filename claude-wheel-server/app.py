#!/usr/bin/env python3
"""
Voice VPS — endpoints:
  POST /stt  — audio file → text (via Groq Whisper API)
  POST /tts  — text → audio mp3 (via Edge TTS)
"""

import asyncio
import contextlib
import difflib
import io
import json
import os
import random
import re
import shlex
import shutil
import subprocess
import tempfile
import time
import uuid

import edge_tts
import httpx
import local_tts
from cryptography.fernet import Fernet
from dotenv import load_dotenv
from fastapi import FastAPI, File, Query, Request, UploadFile, HTTPException, Header, Depends, Body
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from groq import Groq
from transliterate import translit

load_dotenv()

# ── Config ─────────────────────────────────────────────────────────────────
GROQ_API_KEY      = os.environ.get("GROQ_API_KEY", "")
API_KEY           = os.environ.get("API_KEY", "")
WHISPER_MODEL     = os.environ.get("WHISPER_MODEL", "whisper-large-v3-turbo")
WATCHDOG_SESSION  = os.environ.get("WATCHDOG_SESSION", "cw-watchdog")
WATCHDOG_DIR      = os.path.join(os.path.dirname(__file__), "watchdog")
FORMAT_SESSION    = os.environ.get("FORMAT_SESSION", "cw-format")
FORMAT_DIR        = os.path.join(os.path.dirname(__file__), "format")
FORMAT_MODE       = os.environ.get("FORMAT_MODE", "auto")  # auto | always | off

def _validate_api_key(key: str):
    errors = []
    if not key:
        errors.append("API_KEY is not set in .env")
    else:
        if len(key) < 20:
            errors.append("at least 20 characters")
        if not any(c.islower() for c in key):
            errors.append("at least one lowercase letter")
        if not any(c.isupper() for c in key):
            errors.append("at least one uppercase letter")
        if not any(c.isdigit() for c in key):
            errors.append("at least one digit")
    if errors:
        import secrets, string
        alphabet = string.ascii_letters + string.digits
        suggestion = ''.join(secrets.choice(alphabet) for _ in range(32))
        print("\n" + "="*60)
        print("❌  Weak API_KEY. Requirements: " + ", ".join(errors) + ".")
        print("\n💡  Use this generated key:")
        print(f"\n    API_KEY=\"{suggestion}\"")
        print("\n    Copy to .env and restart the server.")
        print("="*60 + "\n")
        raise SystemExit(1)

_validate_api_key(API_KEY)
STT_LANGUAGE   = os.environ.get("STT_LANGUAGE", "ru")  # set to empty string for auto-detect
# /ask runs each turn in the background now (see ask_tasks below), not inside
# one held-open HTTP request, so this is just a safety cap against a truly
# wedged session looping forever — not a normal-case limit on how long a
# real turn is allowed to take.
ASK_TIMEOUT    = int(os.environ.get("ASK_TIMEOUT", "1800"))
IDLE_TIMEOUT   = int(os.environ.get("IDLE_TIMEOUT", "1800"))  # 30 min default
SESSIONS_CONF  = os.path.join(os.path.dirname(__file__), os.environ.get("SESSIONS_LIST", "sessions-list.txt"))
SSH_CREDS_FILE = os.path.join(os.path.dirname(__file__), "ssh-connections.json")

# Known selectable menus we can resolve deterministically, without waking the
# (currently unused) LLM watchdog. Each entry: (match-text lowercased, keys to
# send). Add one here per *specific, already-seen* screen — never a fuzzy
# "looks like a menu" guess; an unmatched menu is just left for the user.
KNOWN_MENUS = [
    ("claude has written up a plan and is ready to execute", ["Enter"]),
]

def _resolve_known_menu(screen: str) -> list[str] | None:
    low = screen.lower()
    for marker, keys in KNOWN_MENUS:
        if marker in low:
            return keys
    return None

def _get_ssh_creds_key() -> bytes:
    """Fernet key for encrypting saved SSH passwords at rest. Generated once and
    persisted to .env so it survives restarts; losing it just means re-entering
    the saved SSH passwords, nothing else depends on it."""
    key = os.environ.get("SSH_CREDS_KEY", "").strip()
    if key:
        return key.encode()
    new_key = Fernet.generate_key().decode()
    with open(os.path.join(os.path.dirname(__file__), ".env"), "a") as f:
        f.write(f"\nSSH_CREDS_KEY={new_key}\n")
    os.environ["SSH_CREDS_KEY"] = new_key
    return new_key.encode()

_ssh_fernet = Fernet(_get_ssh_creds_key())

SSH_KEY_PATH = os.path.expanduser("~/.ssh/claude_wheel_id_ed25519")
SSH_PUBKEY_PATH = SSH_KEY_PATH + ".pub"

def _ensure_ssh_keypair():
    """Generates our one shared identity key (no passphrase — it's used
    non-interactively) the first time it's needed. Saved connections carry no
    password at all after this; the key is installed on each target once."""
    if os.path.exists(SSH_KEY_PATH):
        return
    os.makedirs(os.path.dirname(SSH_KEY_PATH), exist_ok=True)
    subprocess.run(
        ["ssh-keygen", "-t", "ed25519", "-N", "", "-f", SSH_KEY_PATH, "-C", "claude-wheel"],
        capture_output=True, text=True, check=True,
    )

_ensure_ssh_keypair()
with open(SSH_PUBKEY_PATH) as f:
    SSH_PUBKEY = f.read().strip()

def _ssh_check(cmd: list[str], env: dict | None = None, timeout: int = 12) -> dict:
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Connection timed out"}
    if result.returncode == 0:
        return {"ok": True}
    return {"ok": False, "error": (result.stderr or result.stdout).strip()[-300:]}

def _install_ssh_key(host: str, port: int, user: str, password: str) -> dict:
    """One-time: appends our public key to the target's authorized_keys using the
    given password. Idempotent — skips if the key is already present."""
    env = os.environ.copy()
    env["SSHPASS"] = password
    remote_script = (
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && "
        "chmod 600 ~/.ssh/authorized_keys && "
        "KEY=$(cat) && grep -qF \"$KEY\" ~/.ssh/authorized_keys || echo \"$KEY\" >> ~/.ssh/authorized_keys"
    )
    try:
        result = subprocess.run(
            ["sshpass", "-e", "ssh", "-o", "BatchMode=no", "-o", "StrictHostKeyChecking=accept-new",
             "-o", "ConnectTimeout=8", "-p", str(port), f"{user}@{host}", remote_script],
            input=SSH_PUBKEY, capture_output=True, text=True, timeout=12, env=env,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Connection timed out"}
    if result.returncode == 0:
        return {"ok": True}
    return {"ok": False, "error": (result.stderr or result.stdout).strip()[-300:]}

def _remove_ssh_key(entry: dict) -> bool:
    """Best-effort cleanup when a saved connection is deleted: removes our public
    key from the target's authorized_keys, using the key itself. Never raises —
    if the host is unreachable the key is simply left there."""
    remote_script = (
        "KEY=$(cat) && grep -vF \"$KEY\" ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.tmp "
        "&& mv ~/.ssh/authorized_keys.tmp ~/.ssh/authorized_keys"
    )
    try:
        result = subprocess.run(
            ["ssh", "-i", SSH_KEY_PATH, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
             "-o", "ConnectTimeout=6", "-p", str(entry.get("port", 22)), f"{entry['user']}@{entry['host']}", remote_script],
            input=SSH_PUBKEY, capture_output=True, text=True, timeout=10,
        )
        return result.returncode == 0
    except Exception:
        return False

def load_ssh_connections() -> list[dict]:
    if not os.path.exists(SSH_CREDS_FILE):
        return []
    with open(SSH_CREDS_FILE) as f:
        return json.load(f)

def save_ssh_connections(conns: list[dict]):
    with open(SSH_CREDS_FILE, "w") as f:
        json.dump(conns, f, indent=2)

def _ssh_session_name(entry: dict) -> str:
    return "ssh-" + re.sub(r"[^a-z0-9_-]+", "-", entry["name"].strip().lower()).strip("-")

def _ssh_public(c: dict) -> dict:
    return {
        "id": c["id"], "name": c["name"], "host": c["host"], "port": c.get("port", 22), "user": c["user"],
        "connected": _ssh_pane_alive(_ssh_session_name(c)),
    }

def tmux_target(session: str) -> str:
    """Exact-match tmux target. Without '=', tmux -t falls back to prefix matching,
    so '-t zoo' would hit a running 'zoo-web' session when 'zoo' itself isn't running.
    The trailing ':' is required for pane-targeting commands (capture-pane, send-keys,
    display-message, paste-buffer) — bare '=name' only works for session-targeting
    commands (has-session, kill-session, rename-session)."""
    return f"={session}:"

# ── Session state ───────────────────────────────────────────────────────────
last_activity: dict[str, float] = {}
session_locks: dict[str, asyncio.Lock] = {}
sessions_conf_lock = asyncio.Lock()
watchdog_lock = asyncio.Lock()
format_lock   = asyncio.Lock()

def get_session_lock(session: str) -> asyncio.Lock:
    if session not in session_locks:
        session_locks[session] = asyncio.Lock()
    return session_locks[session]

def session_log(session: str) -> str:
    return f"/tmp/claude_output_{session}.log"

def load_sessions() -> dict[str, str]:
    """Load session name → directory from sessions.conf."""
    sessions = {}
    try:
        with open(SESSIONS_CONF) as f:
            for line in f:
                line = line.strip()
                if line and ':' in line:
                    name, _, path = line.partition(':')
                    sessions[name.strip()] = path.strip()
    except FileNotFoundError:
        pass
    return sessions

def is_running(session: str) -> bool:
    result = subprocess.run(["tmux", "has-session", "-t", tmux_target(session)], capture_output=True)
    return result.returncode == 0

def claude_alive(session: str) -> bool:
    """True if Claude itself is the pane's foreground process. A tmux session can
    outlive Claude (it exited, e.g. on "No, exit" in the trust dialog) — pasting
    into it then would feed text straight to the shell."""
    result = subprocess.run(
        ["tmux", "display-message", "-t", tmux_target(session), "-p", "#{pane_current_command}"],
        capture_output=True, text=True
    )
    return result.returncode == 0 and result.stdout.strip() in ("claude", "node")

async def wait_for_claude_ready(session: str, timeout: int = 30):
    """Wait for Claude to load: first detect screen change, then wait for stability."""
    def capture():
        return subprocess.run(["tmux", "capture-pane", "-t", tmux_target(session), "-p"], capture_output=True, text=True).stdout

    deadline = time.time() + timeout

    # Phase 1: wait for screen to change from initial state (Claude started loading)
    initial = capture()
    while time.time() < deadline:
        await asyncio.sleep(1)
        if capture() != initial:
            break

    # Phase 2: wait for screen to stabilize (Claude finished loading)
    prev = ""
    stable_count = 0
    while time.time() < deadline:
        current = capture()
        if current and current == prev:
            stable_count += 1
            if stable_count >= 2:
                return True
        else:
            stable_count = 0
        prev = current
        await asyncio.sleep(2)
    return False

def has_conversation_history(work_dir: str) -> bool:
    """Check if Claude has conversation history for this directory."""
    encoded = work_dir.replace('/', '-')
    claude_projects = os.path.expanduser(f"~/.claude/projects/{encoded}")
    if not os.path.isdir(claude_projects):
        return False
    return any(f.endswith('.jsonl') for f in os.listdir(claude_projects))

def ensure_running(session: str, work_dir: str) -> bool:
    """Start session (or Claude inside it) if not running. Returns True if Claude was just started."""
    running = is_running(session)
    if running and claude_alive(session):
        return False
    if not running:
        subprocess.run(["tmux", "new-session", "-d", "-s", session, "-c", work_dir])
    cmd = "claude --continue" if has_conversation_history(work_dir) else "claude"
    subprocess.run(["tmux", "send-keys", "-t", tmux_target(session), cmd, "Enter"])
    print(f"[session] {'started' if not running else 'restarted claude in'}: {session} ({cmd})", flush=True)
    return True

def pending_input(session: str) -> str:
    """Text still sitting in Claude's input box (the "❯" line right above the
    bottom rule), or "" if it's empty. Used to detect a swallowed Enter."""
    screen = subprocess.run(
        ["tmux", "capture-pane", "-t", tmux_target(session), "-p", "-e"],
        capture_output=True, text=True
    ).stdout.splitlines()
    for i in range(len(screen) - 1, -1, -1):
        raw = screen[i]
        if "❯" not in raw:
            continue
        after = raw.split("❯", 1)[1].lstrip("\xa0 ")
        if not any("─" * 20 in l for l in screen[i + 1:i + 4]):
            return ""
        # Claude shows its own next-prompt suggestion in dim text (ESC[2m);
        # that is not user input — pressing Enter would send it.
        if after.startswith("\x1b[2m"):
            return ""
        return re.sub(r"\x1b\[[0-9;]*m", "", after).strip()
    return ""

async def submit_input(session: str, attempts: int = 3):
    """Press Enter and make sure Claude actually took the input. Right after
    startup (esp. `claude --continue` on a long history) the first Enter can be
    swallowed, leaving the text in the box to get glued to the next message."""
    for attempt in range(attempts):
        subprocess.run(["tmux", "send-keys", "-t", tmux_target(session), "\r"], capture_output=True)
        await asyncio.sleep(1.0)
        if not pending_input(session):
            return
        print(f"[ask] {session}: input still pending after Enter (attempt {attempt + 1}), retrying", flush=True)
    print(f"[ask] {session}: input still pending after {attempts} Enters", flush=True)

def stop_session(session: str):
    subprocess.run(["tmux", "kill-session", "-t", tmux_target(session)], capture_output=True)
    last_activity.pop(session, None)
    print(f"[session] stopped: {session}", flush=True)

# ───────────────────────────────────────────────────────────────────────────

app = FastAPI()
groq_client = Groq(api_key=GROQ_API_KEY)

_HALLUCINATIONS = {
    "продолжение следует", "субтитры сделал дина нечаева",
    "субтитры добавил дина нечаева", "субтитры сделал dimatorzok",
    "редактор субтитров", "www.tvsubtitles.net",
    "спасибо за просмотр", "подпишитесь на канал",
}

def strip_hallucinations(text: str) -> str:
    """Whisper sometimes tacks one of these stock phrases onto the end of a
    transcript when real speech trails off into silence. Strip it off instead
    of discarding the whole transcript, since the real speech before it is
    still valid."""
    t = text.strip()
    while True:
        core = t.rstrip(' .…').strip()
        lower = core.lower()
        for phrase in _HALLUCINATIONS:
            if lower == phrase or lower.endswith(' ' + phrase):
                t = core[:len(core) - len(phrase)].rstrip(' ,.-—')
                break
        else:
            return core


# ── Auth ────────────────────────────────────────────────────────────────────

def verify_key(x_api_key: str = Header(None), api_key: str = Query(None)):
    key = x_api_key or api_key
    if key != API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

def get_groq_client(x_groq_api_key: str = Header(None)) -> Groq:
    """Return a Groq client using the per-request key if provided, otherwise the server default."""
    if x_groq_api_key:
        return Groq(api_key=x_groq_api_key)
    return groq_client


# ── STT endpoint ────────────────────────────────────────────────────────────

@app.post("/stt")
async def speech_to_text(audio: UploadFile = File(...), language: str = Query(None), _=Depends(verify_key), client: Groq = Depends(get_groq_client)):
    """Receive audio file, return transcribed text via Groq Whisper."""
    lang = language or STT_LANGUAGE  # request param overrides default
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
        tmp_path = f.name
        f.write(await audio.read())

    try:
        with open(tmp_path, "rb") as f:
            kwargs = {"model": WHISPER_MODEL, "file": f}
            if lang:
                kwargs["language"] = lang
            result = client.audio.transcriptions.create(**kwargs)
        text = strip_hallucinations(result.text.strip())
        return {"text": text}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(tmp_path)


# ── TTS endpoint ────────────────────────────────────────────────────────────

EDGE_TTS_VOICES = {
    'ru': {'female': 'ru-RU-SvetlanaNeural', 'male': 'ru-RU-DmitryNeural'},
    'en': {'female': 'en-US-AriaNeural',      'male': 'en-US-GuyNeural'},
    'de': {'female': 'de-DE-KatjaNeural',     'male': 'de-DE-ConradNeural'},
    'fr': {'female': 'fr-FR-DeniseNeural',    'male': 'fr-FR-HenriNeural'},
    'es': {'female': 'es-ES-ElviraNeural',    'male': 'es-ES-AlvaroNeural'},
    'zh': {'female': 'zh-CN-XiaoxiaoNeural',  'male': 'zh-CN-YunxiNeural'},
    'ja': {'female': 'ja-JP-NanamiNeural',    'male': 'ja-JP-KeitaNeural'},
}

_TTS_CONCURRENCY = asyncio.Semaphore(1)

TTS_PROXY_URL = os.environ.get("TTS_PROXY_URL", "").rstrip("/")
TTS_PROXY_KEY = os.environ.get("TTS_PROXY_KEY", "")
_default_ca = os.path.expanduser("~/certs/ca/root-ca.crt")
TTS_PROXY_CA = os.environ.get("TTS_PROXY_CA") or (_default_ca if os.path.exists(_default_ca) else True)

_TTS_ERROR_MP3_PATH = os.path.join(os.path.dirname(__file__), "assets", "tts_error.mp3")
_tts_error_mp3_cache: bytes | None = None

def _tts_error_fallback() -> bytes:
    """A pre-generated 'Ошибка при озвучивании блока' clip, played in place of
    a chunk whose TTS call failed, so one bad chunk doesn't silently vanish or
    take the rest of the response down with it."""
    global _tts_error_mp3_cache
    if _tts_error_mp3_cache is None:
        with open(_TTS_ERROR_MP3_PATH, "rb") as f:
            _tts_error_mp3_cache = f.read()
    return _tts_error_mp3_cache

async def _tts_via_proxy(text: str, voice: str) -> bytes:
    """Routes the edge-tts call through claude-wheel-tts-proxy on a separate VPS
    whose IP isn't blocked by Microsoft. See TTS_PROXY_URL/TTS_PROXY_KEY in .env.
    Trusts our own private CA (root-ca.crt) by default, since the proxy's cert
    is typically issued by it rather than a public CA."""
    async with httpx.AsyncClient(timeout=45, verify=TTS_PROXY_CA) as client:
        r = await client.post(
            f"{TTS_PROXY_URL}/tts",
            headers={"X-Api-Key": TTS_PROXY_KEY},
            json={"text": text, "voice": voice},
        )
        if r.status_code >= 400:
            # raise_for_status()'s message is just "500 for url ..." — the
            # proxy's actual error (why edge-tts failed on its end) is in the
            # body, and that's the only diagnostic we get without SSH access
            # to that VPS (port 22 isn't reachable from here).
            raise RuntimeError(f"proxy {r.status_code}: {r.text[:300]}")
        ctype = r.headers.get("content-type", "")
        if not ctype.startswith("audio/"):
            raise RuntimeError(f"proxy returned non-audio ({ctype or 'no content-type'}): {r.text[:200]}")
        return r.content

async def _local_tts_mp3(text: str, language: str, gender: str) -> bytes:
    """local_tts gives back WAV; the client always saves chunks as .mp3
    (fetchTtsBase64/playBase64Mp3), so re-encode here rather than teach the
    client about a second audio format just for the fallback path."""
    wav_bytes = await asyncio.to_thread(local_tts.synthesize, text, language, gender)
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-y", "-i", "-", "-f", "mp3", "-codec:a", "libmp3lame", "-b:a", "64k", "-",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    mp3_bytes, _ = await proc.communicate(wav_bytes)
    if proc.returncode != 0 or not mp3_bytes:
        raise RuntimeError("ffmpeg wav->mp3 conversion failed")
    return mp3_bytes

async def _tts_chunk(text: str, voice: str, language: str, gender: str, retries: int = 0) -> bytes:
    """edge-tts talks to an unofficial Microsoft endpoint. As of 2026-10-14 our
    own IP was fully blocked (100% 403, even single sequential requests) —
    likely because our own concurrency+retry pattern (parallel WS handshakes,
    retries firing in bursts) looked like scraping/abuse rather than normal
    use. Retries are pointless against a block and only add to that
    footprint — stay at 0 here too, even through the proxy; getting that IP
    blocked the same way means starting this whole dance over on a third VPS.
    Set TTS_PROXY_URL to route around a block on our own IP via
    claude-wheel-tts-proxy on a separate VPS; concurrency is capped low too.

    Never raises — a failed chunk (timeout, proxy down, block, ...) first
    tries local_tts (a different, offline voice) so the user still gets real
    speech instead of a generic clip; only if that's unavailable/fails too
    does it fall back to the pre-recorded error clip. Either way the client
    always gets 200 audio back and the rest of the chunks keep playing."""
    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        try:
            async with _TTS_CONCURRENCY:
                if TTS_PROXY_URL:
                    audio, source = await _tts_via_proxy(text, voice), "proxy"
                else:
                    communicate = edge_tts.Communicate(text, voice)
                    buf = io.BytesIO()
                    async for chunk in communicate.stream():
                        if chunk["type"] == "audio":
                            buf.write(chunk["data"])
                    audio, source = buf.getvalue(), "edge-tts"
            # A "successful" response with no audio used to be returned as-is:
            # the phone played silence and the chunk vanished without a trace.
            if not audio:
                raise RuntimeError(f"{source} returned empty audio")
            print(f"[tts] {source} ok: {len(audio)} bytes for {len(text)} chars", flush=True)
            return audio
        except Exception as e:
            last_exc = e
            if attempt < retries:
                await asyncio.sleep(0.5 * (attempt + 1) + random.uniform(0, 0.4))

    if local_tts.available(language):
        try:
            result = await _local_tts_mp3(text, language, gender)
            print(f"[tts] chunk failed ({last_exc}), used local fallback voice", flush=True)
            return result
        except Exception as e:
            print(f"[tts] local fallback also failed ({e}), using static clip", flush=True)

    print(f"[tts] chunk failed, using fallback clip: {last_exc}", flush=True)
    return _tts_error_fallback()

@app.api_route("/tts", methods=["GET", "POST"])
async def text_to_speech(
    request: Request,
    text: str = Query(None),
    _=Depends(verify_key),
):
    import base64 as _b64
    language = 'ru'
    gender = 'female'
    texts = None
    if request.method == "POST":
        try:
            body = await request.json()
            text = body.get("text", text)
            texts = body.get("texts", None)
            language = body.get("language", "ru")
            gender = body.get("gender", "female")
        except Exception:
            pass

    voices = EDGE_TTS_VOICES.get(language, EDGE_TTS_VOICES['en'])
    voice = voices.get(gender, voices['female'])

    if texts:
        try:
            results = await asyncio.gather(*[_tts_chunk(t, voice, language, gender) for t in texts])
            return {"chunks": [_b64.b64encode(r).decode() for r in results]}
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))

    if text is None:
        raise HTTPException(status_code=400, detail="text parameter required")
    try:
        mp3_buf = io.BytesIO(await _tts_chunk(text, voice, language, gender))
        mp3_buf.seek(0)
        return StreamingResponse(mp3_buf, media_type="audio/mpeg")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── Ask endpoint ────────────────────────────────────────────────────────────

class AskRequest(BaseModel):
    text: str
    source: str | None = None  # "voice" when text came from STT, for the garbled-transcription hint below

# Each /ask turn runs as a background task, keyed by a one-off id, instead of
# inside one HTTP request held open for the whole turn — a connection kept
# open and silent for minutes doesn't survive real mobile networks (carrier
# NAT can drop it with neither side told, leaving the phone spinning forever
# even though the session finished). /ask just starts the turn and hands back
# an id; the caller polls /ask-status with it, and a dropped poll just means
# the next one re-syncs instead of losing the result.
ask_tasks: dict[str, dict] = {}

def _prune_ask_tasks(max_age: float = 3600):
    cutoff = time.time() - max_age
    for tid, t in list(ask_tasks.items()):
        if t["status"] != "running" and t["created"] < cutoff:
            del ask_tasks[tid]

@app.post("/ask")
async def ask_claude(body: AskRequest, session: str = Query(...), lock: bool = Query(True), _=Depends(verify_key)):
    """Start a turn in the Claude tmux session in the background; poll
    /ask-status with the returned id for the result."""
    sessions_conf = load_sessions()
    if session not in sessions_conf:
        raise HTTPException(status_code=404, detail=f"Session '{session}' not found")

    _prune_ask_tasks()
    task_id = uuid.uuid4().hex
    ask_tasks[task_id] = {"status": "running", "created": time.time()}
    asyncio.create_task(_run_ask(task_id, session, sessions_conf[session], body, lock))
    return {"id": task_id, "status": "running"}


@app.get("/ask-status")
def ask_status(id: str = Query(...), _=Depends(verify_key)):
    task = ask_tasks.get(id)
    if not task:
        raise HTTPException(status_code=404, detail="Unknown or expired ask task")
    return task


async def _run_ask(task_id: str, session: str, work_dir: str, body: AskRequest, lock: bool):
    created = ask_tasks[task_id]["created"]
    try:
        await _run_ask_inner(task_id, session, work_dir, body, lock, created)
    except HTTPException as e:
        ask_tasks[task_id] = {"status": "error", "created": created, "detail": e.detail}
    except Exception as e:
        print(f"[ask] {session}: unhandled error: {e!r}", flush=True)
        ask_tasks[task_id] = {"status": "error", "created": created, "detail": str(e)}


async def _run_ask_inner(task_id: str, session: str, work_dir: str, body: AskRequest, lock: bool, created: float):
    async with (get_session_lock(session) if lock else contextlib.AsyncExitStack()):
        if not is_running(session) or not claude_alive(session):
            # A session restarting here (after being stopped, or after an
            # idle timeout) hits the same "trust this folder?" prompt a
            # brand-new one does if trust was ever lost/not yet recorded.
            # ensure_running's blind "claude --continue" + Enter doesn't
            # handle that dialog — it just sits there while the real user
            # text gets typed into it instead of reaching Claude. Clear that
            # first, the same way session creation does.
            await ensure_trusted(session, work_dir)
        just_started = ensure_running(session, work_dir)
        if just_started:
            await wait_for_claude_ready(session)
        last_activity[session] = time.time()

        log_path = session_log(session)

        # Clear log
        open(log_path, "w").close()

        # Exit copy-mode if pane is in it
        pane_mode = subprocess.run(
            ["tmux", "display-message", "-t", tmux_target(session), "-p", "#{pane_in_mode}"],
            capture_output=True, text=True
        )
        if pane_mode.stdout.strip() == "1":
            subprocess.run(["tmux", "send-keys", "-t", tmux_target(session), "-X", "cancel"], capture_output=True)
            time.sleep(0.2)

        # Inject text into tmux via temp file (reliable for long text)
        injected_text = body.text
        if body.source == "voice":
            # Speech-to-text occasionally mangles words into something that still
            # parses as a sentence, just not the right one. Flag it so a weirdly
            # specific instruction gets a clarifying question instead of a
            # confident wrong guess.
            injected_text = (
                "[voice input, transcribed by STT — if a word or instruction "
                "looks oddly specific or out of place, it may be a misrecognition; "
                "ask rather than guess]\n" + injected_text
            )
        tmp_input = f"/tmp/claude_tmux_input_{session}.txt"
        with open(tmp_input, "w") as f:
            f.write(injected_text)
        subprocess.run(["tmux", "load-buffer", tmp_input], capture_output=True)
        result = subprocess.run(["tmux", "paste-buffer", "-t", tmux_target(session)], capture_output=True, text=True)
        if result.returncode != 0:
            raise HTTPException(status_code=503, detail="Session unavailable. Make sure Claude is running, or switch to another session.")
        await asyncio.sleep(0.2)
        await submit_input(session)

        # Poll for terminator. Some turns (slash commands like /compact) never
        # produce a new assistant text message, so the Stop hook that writes
        # ENDENDENDENDEND never fires — without a fallback, this would hang
        # for the full ASK_TIMEOUT every time. Track the pane's busy/idle
        # state as a second signal: once we've seen it busy ("esc to
        # interrupt") and then watch it go idle and stable, treat that as
        # completion even with no marker.
        busy_seen = False
        idle_stable_count = 0
        prev_screen = None
        last_capture = 0.0
        deadline = time.time() + ASK_TIMEOUT
        while time.time() < deadline:
            await asyncio.sleep(0.5)
            try:
                with open(log_path, "r") as f:
                    content = f.read()
            except FileNotFoundError:
                content = ""
            if "ENDENDENDENDEND" in content:
                response = content.split("ENDENDENDENDEND")[0].strip()
                # Keep the real reply in "text" (for display/copy) even when it
                # gets rewritten for listening — otherwise the user loses the
                # actual command/path they needed, left with only a spoken
                # paraphrase of it.
                result = {"status": "done", "created": created, "text": strip_markdown(response)}
                if needs_formatting(response):
                    result["speech_text"] = strip_markdown(await format_response(response))
                ask_tasks[task_id] = result
                return

            now = time.time()
            if now - last_capture < 2:
                continue
            last_capture = now

            screen = subprocess.run(
                ["tmux", "capture-pane", "-t", tmux_target(session), "-p"],
                capture_output=True, text=True
            ).stdout
            if screen == prev_screen:
                # A selectable menu (permission prompt, trust dialog, ...) looks
                # idle too, but it's waiting on a real decision, not finished —
                # firing the no-text fallback here would hand the phone a fake
                # "done" and hide the pending prompt instead of letting it be
                # resolved. A handful of these are known, safe and always
                # resolved the same way (KNOWN_MENUS) — dismiss those directly;
                # anything else is left pending, same as before.
                awaiting_choice = any(re.match(r"\s*❯\s*\d+\.", line) for line in screen.splitlines())
                if awaiting_choice:
                    keys = _resolve_known_menu(screen)
                    if keys:
                        print(f"[ask] {session}: known menu matched, sending {keys}", flush=True)
                        subprocess.run(["tmux", "send-keys", "-t", tmux_target(session)] + keys, capture_output=True)
                        idle_stable_count = 0
                        continue
                if busy_seen and not awaiting_choice:
                    idle_stable_count += 1
                    if idle_stable_count >= 3:
                        print(f"[ask] {session}: pane went idle with no ENDENDENDENDEND "
                              f"(likely a command with no assistant-text reply, e.g. /compact)", flush=True)
                        fallback = "✓ Готово (без текстового ответа — вероятно, команда вроде /compact)"
                        ask_tasks[task_id] = {
                            "status": "done", "created": created, "text": fallback,
                            "speech_text": strip_markdown(await format_response(fallback)),
                        }
                        return
            else:
                # Screen changed since the last control capture — re-check busy state.
                idle_stable_count = 0
                if "esc to interrupt" in screen:
                    busy_seen = True
                prev_screen = screen

    raise HTTPException(status_code=504, detail="Claude response timeout")


# ── Dispatch endpoint ───────────────────────────────────────────────────────

PROJECT_TEMPLATE = os.path.join(os.path.dirname(__file__), "templates", "new-project")

def _is_trusted(path: str) -> bool:
    """True if Claude Code has accepted the trust dialog for this path or for the
    git repo it lives in — Claude records trust at the repo root (format/ inside
    the claude-wheel repo is stored as the repo root). An arbitrary trusted
    parent outside the repo does not count: Claude still prompts there."""
    try:
        with open(os.path.expanduser("~/.claude.json")) as f:
            projects = json.load(f).get("projects", {})
    except (OSError, ValueError):
        return False
    candidates = [os.path.abspath(path)]
    git_root = subprocess.run(
        ["git", "-C", path, "rev-parse", "--show-toplevel"], capture_output=True, text=True
    )
    if git_root.returncode == 0 and git_root.stdout.strip():
        candidates.append(git_root.stdout.strip())
    return any(projects.get(p, {}).get("hasTrustDialogAccepted") for p in candidates)

def _trust_session(name: str, path: str, timeout: int = 30):
    """Start Claude in a tmux session, accept the trust-folder prompt, then kill it.

    The prompt focuses "No, exit" by default, so plain Enter exits instead of
    trusting. It also ignores keys that arrive right after it renders (typeahead
    guard), so pressing Down immediately gets dropped and the following Enter
    lands on "No, exit". Hence: wait for the dialog to settle, press Down, and
    press Enter only once the cursor is confirmed on "Yes, I trust this folder".
    Success is verified via ~/.claude.json, not by screen scraping."""
    if _is_trusted(path):
        return True

    def capture():
        return subprocess.run(
            ["tmux", "capture-pane", "-t", tmux_target(name), "-p"],
            capture_output=True, text=True
        ).stdout

    def yes_focused(screen: str) -> bool:
        return any("❯" in line and "yes, i trust" in line.lower() for line in screen.splitlines())

    subprocess.run(["tmux", "new-session", "-d", "-s", name, "-c", path])
    subprocess.run(["tmux", "send-keys", "-t", tmux_target(name), "claude", "Enter"])

    trusted = False
    no_prompt_polls = 0
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.5)
        if _is_trusted(path):
            trusted = True
            break
        screen = capture()
        if "yes, i trust" not in screen.lower():
            # Claude reached its input box without asking — nothing to accept.
            if claude_alive(name) and "❯" in screen and "─" * 20 in screen:
                no_prompt_polls += 1
                if no_prompt_polls >= 4:
                    trusted = True
                    break
            else:
                no_prompt_polls = 0
            continue
        time.sleep(1.5)  # let the typeahead guard expire
        if not yes_focused(capture()):
            subprocess.run(["tmux", "send-keys", "-t", tmux_target(name), "Down"])
            time.sleep(0.5)
        if yes_focused(capture()):
            subprocess.run(["tmux", "send-keys", "-t", tmux_target(name), "Enter"])
            # wait for Claude to persist the decision
            end = time.time() + 5
            while time.time() < end and not _is_trusted(path):
                time.sleep(0.3)
            trusted = _is_trusted(path)
            break
        # Down was swallowed — loop and retry

    print(f"[trust] {path}: {'trusted' if trusted else 'NOT trusted'}", flush=True)
    subprocess.run(["tmux", "kill-session", "-t", tmux_target(name)], capture_output=True)
    return trusted

async def ensure_trusted(name: str, path: str):
    """Make sure Claude won't stop on the trust prompt in path before an
    unattended session is started there. No-op when already trusted."""
    os.makedirs(path, exist_ok=True)
    if not _is_trusted(path):
        await asyncio.to_thread(_trust_session, name, path)

def _set_log_marker(work_dir: str, enable: bool):
    marker = os.path.join(work_dir, ".log-conversation")
    if enable:
        open(marker, "w").close()
    else:
        try:
            os.remove(marker)
        except FileNotFoundError:
            pass

@app.post("/dispatch")
async def dispatch(action: str = Query(...), session: str = Query(None), dir: str = Query(None), project_mode: str = Query(None), new_name: str = Query(None), log_conversation: str = Query(None), _=Depends(verify_key)):
    """Manage Claude tmux sessions."""
    sessions_conf = load_sessions()

    if action == "list":
        result = subprocess.run(["tmux", "ls", "-F", "#{session_name}"], capture_output=True, text=True)
        running = set(result.stdout.strip().splitlines()) if result.returncode == 0 else set()
        return {
            "sessions": [
                {"name": name, "dir": path, "running": name in running}
                for name, path in sessions_conf.items()
            ],
        }

    if action == "switch":
        # Client-side only now — server just validates the session exists
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        session = session.lower().strip()

        if session not in sessions_conf:
            try:
                session_latin = translit(session, 'ru', reversed=True)
            except Exception:
                session_latin = session
            matches = difflib.get_close_matches(session_latin, sessions_conf.keys(), n=1, cutoff=0.7)
            if matches:
                session = matches[0]
            else:
                raise HTTPException(status_code=404, detail=f"Session '{session}' not in sessions.conf")

        print(f"[dispatch] client switched to: {session}", flush=True)
        return {"ok": True, "session": session}

    if action == "stop":
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        if session not in sessions_conf:
            raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
        stop_session(session)
        return {"ok": True}

    if action == "recreate":
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        session = session.lower().strip()

        if session not in sessions_conf:
            raise HTTPException(status_code=404, detail=f"Session '{session}' not in sessions.conf")

        work_dir = sessions_conf[session]
        new_name = f"{session}_new"
        subprocess.run(["tmux", "new-session", "-d", "-s", new_name, "-c", work_dir])
        subprocess.run(["tmux", "send-keys", "-t", tmux_target(new_name), "claude", "Enter"])
        if is_running(session):
            subprocess.run(["tmux", "kill-session", "-t", tmux_target(session)], capture_output=True)
        subprocess.run(["tmux", "rename-session", "-t", tmux_target(new_name), session], capture_output=True)
        last_activity[session] = time.time()
        print(f"[dispatch] recreated: {session}", flush=True)
        return {"ok": True, "session": session}

    if action == "create":
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        session = session.strip().lower()
        work_dir = (dir.strip() if dir else None) or os.path.expanduser("~")

        if project_mode and os.path.isdir(PROJECT_TEMPLATE):
            # Copy template (creates lab/ and discussion/ subfolders)
            if not os.path.exists(work_dir):
                shutil.copytree(PROJECT_TEMPLATE, work_dir)
            else:
                shutil.copytree(PROJECT_TEMPLATE, work_dir, dirs_exist_ok=True)

            lab_dir = os.path.join(work_dir, "lab")
            disc_dir = os.path.join(work_dir, "discussion")
            lab_name  = f"{session}-lab"
            disc_name = f"{session}-discussion"

            await ensure_trusted(lab_name,  lab_dir)
            await ensure_trusted(disc_name, disc_dir)

            _set_log_marker(work_dir, log_conversation == "1")

            async with sessions_conf_lock:
                with open(SESSIONS_CONF, "a") as f:
                    f.write(f"{lab_name}: {lab_dir}\n")
                    f.write(f"{disc_name}: {disc_dir}\n")

            print(f"[dispatch] created: {lab_name}, {disc_name}", flush=True)
            return {"ok": True, "sessions": [lab_name, disc_name]}
        else:
            check = subprocess.run(["tmux", "has-session", "-t", tmux_target(session)], capture_output=True)
            if check.returncode == 0:
                raise HTTPException(status_code=409, detail=f"Session '{session}' already exists")
            await ensure_trusted(session, work_dir)
            _set_log_marker(work_dir, log_conversation == "1")
            async with sessions_conf_lock:
                with open(SESSIONS_CONF, "a") as f:
                    f.write(f"{session}: {work_dir}\n")
            print(f"[dispatch] created: {session}", flush=True)
            return {"ok": True, "session": session}

    if action == "rename":
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        new_name = (new_name or "").strip().lower()
        if not new_name:
            raise HTTPException(status_code=400, detail="new_name required")
        if session not in sessions_conf:
            raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
        if new_name in sessions_conf:
            raise HTTPException(status_code=409, detail=f"Session '{new_name}' already exists")
        work_dir = sessions_conf[session]
        # rename tmux session if running
        if is_running(session):
            subprocess.run(["tmux", "rename-session", "-t", tmux_target(session), new_name], capture_output=True)
        # update sessions.conf
        async with sessions_conf_lock:
            try:
                with open(SESSIONS_CONF, "r") as f:
                    lines = f.readlines()
                with open(SESSIONS_CONF, "w") as f:
                    for line in lines:
                        if line.startswith(f"{session}:") or line.startswith(f"{session} :"):
                            f.write(f"{new_name}: {work_dir}\n")
                        else:
                            f.write(line)
            except FileNotFoundError:
                pass
        if session in last_activity:
            last_activity[new_name] = last_activity.pop(session)
        print(f"[dispatch] renamed: {session} → {new_name}", flush=True)
        return {"ok": True, "session": new_name}

    if action == "close":
        if not session:
            raise HTTPException(status_code=400, detail="session required")
        if session not in sessions_conf:
            raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
        stop_session(session)
        async with sessions_conf_lock:
            try:
                with open(SESSIONS_CONF, "r") as f:
                    lines = f.readlines()
                with open(SESSIONS_CONF, "w") as f:
                    for line in lines:
                        if not line.startswith(f"{session}:") and not line.startswith(f"{session} :"):
                            f.write(line)
            except FileNotFoundError:
                pass
        print(f"[dispatch] closed: {session}", flush=True)
        return {"ok": True}

    raise HTTPException(status_code=400, detail=f"Unknown action: {action}")


# ── Folder browser (for "connect to existing project" picker) ──────────────

@app.get("/list-dirs")
def list_dirs(path: str = Query(None), _=Depends(verify_key)):
    """List subdirectories of a path, for the mobile folder picker. Defaults to ~/solutions."""
    home = os.path.expanduser("~")
    target = os.path.abspath(path) if path else os.path.join(home, "solutions")
    if not (target == home or target.startswith(home + os.sep)):
        raise HTTPException(status_code=400, detail="Path must be inside home directory")
    if not os.path.isdir(target):
        raise HTTPException(status_code=404, detail="Directory not found")
    try:
        dirs = sorted(
            entry for entry in os.listdir(target)
            if not entry.startswith('.') and os.path.isdir(os.path.join(target, entry))
        )
    except PermissionError:
        dirs = []
    parent = os.path.dirname(target) if target != home else None
    return {"path": target, "parent": parent, "dirs": dirs}


# ── Watchdog endpoint ───────────────────────────────────────────────────────

class WatchdogRequest(BaseModel):
    session: str
    messages: list[dict]  # [{role: "user"|"assistant", text: "..."}]

@app.post("/watchdog")
async def watchdog_endpoint(body: WatchdogRequest, _=Depends(verify_key)):
    """Ask watchdog Claude session to auto-approve a hung session's confirmation prompt."""
    print(f"[watchdog] request: session={body.session} messages={len(body.messages)}", flush=True)

    if not is_running(body.session):
        print(f"[watchdog] session not running: {body.session}", flush=True)
        raise HTTPException(status_code=404, detail=f"Session '{body.session}' not running")

    # Capture last 30 lines of hung session terminal
    terminal = subprocess.run(
        ["tmux", "capture-pane", "-t", tmux_target(body.session), "-p", "-S", "-30"],
        capture_output=True, text=True
    ).stdout.strip()
    print(f"[watchdog] terminal ({len(terminal)} chars):\n{terminal}\n---", flush=True)

    async with watchdog_lock:
        # Always start a fresh Claude session — no context from previous decisions
        was_running = is_running(WATCHDOG_SESSION)
        if was_running:
            subprocess.run(["tmux", "kill-session", "-t", tmux_target(WATCHDOG_SESSION)], capture_output=True)
        await ensure_trusted(WATCHDOG_SESSION, WATCHDOG_DIR)
        subprocess.run(["tmux", "new-session", "-d", "-s", WATCHDOG_SESSION, "-c", WATCHDOG_DIR])
        subprocess.run(["tmux", "send-keys", "-t", tmux_target(WATCHDOG_SESSION), "claude", "Enter"])
        print(f"[watchdog] started fresh session (was_running={was_running}), waiting for ready...", flush=True)
        ready = await wait_for_claude_ready(WATCHDOG_SESSION, timeout=30)
        print(f"[watchdog] claude ready={ready}", flush=True)
        if not claude_alive(WATCHDOG_SESSION):
            print("[watchdog] Claude is not running in the watchdog session — skipping", flush=True)
            return {"resolved": False, "reason": "watchdog Claude not running"}

        log_path = session_log(WATCHDOG_SESSION)
        open(log_path, "w").close()
        print(f"[watchdog] log cleared: {log_path}", flush=True)

        # Build prompt
        messages_text = "\n".join(
            f"[{'USER' if m.get('role') == 'user' else 'CLAUDE'}]: {m.get('text', '')}"
            for m in body.messages[-4:]
        )
        prompt = (
            f"[HUNG SESSION: {body.session}]\n"
            f"[TERMINAL — last 30 lines]\n{terminal}\n\n"
            f"[RECENT CHAT]\n{messages_text}\n\n"
            f"Decide: APPROVE or SKIP."
        )
        print(f"[watchdog] prompt ({len(prompt)} chars):\n{prompt}\n---", flush=True)

        tmp_input = "/tmp/watchdog_input.txt"
        with open(tmp_input, "w") as f:
            f.write(prompt)
        r1 = subprocess.run(["tmux", "load-buffer", tmp_input], capture_output=True)
        r2 = subprocess.run(["tmux", "paste-buffer", "-t", tmux_target(WATCHDOG_SESSION)], capture_output=True)
        print(f"[watchdog] paste: load={r1.returncode} paste={r2.returncode}", flush=True)
        await asyncio.sleep(0.2)
        await submit_input(WATCHDOG_SESSION)
        print(f"[watchdog] prompt sent, polling log...", flush=True)

        # Poll for response (60s timeout)
        deadline = time.time() + 60
        last_log_size = 0
        while time.time() < deadline:
            await asyncio.sleep(0.5)
            try:
                with open(log_path) as f:
                    content = f.read()
            except FileNotFoundError:
                continue
            if len(content) != last_log_size:
                print(f"[watchdog] log growing: {last_log_size} → {len(content)} chars", flush=True)
                last_log_size = len(content)
            if "ENDENDENDENDEND" in content:
                response = content.split("ENDENDENDENDEND")[0].strip()
                lines = response.splitlines()
                approved = lines[0].strip().upper() == "APPROVE" if lines else False
                print(f"[watchdog] {body.session}: {'APPROVE' if approved else 'SKIP'} — {response[:200]}", flush=True)
                if approved:
                    keys = lines[1].strip().split() if len(lines) > 1 else ["Enter"]
                    print(f"[watchdog] sending keys: {keys}", flush=True)
                    for key in keys:
                        subprocess.run(["tmux", "send-keys", "-t", tmux_target(body.session), key])
                        await asyncio.sleep(0.1)
                return {"resolved": approved, "reason": response}

        print(f"[watchdog] timeout. log size={last_log_size}, last content: {content[:300] if last_log_size else '(empty)'}", flush=True)
        return {"resolved": False, "reason": "watchdog timeout"}


# ── Format endpoint ──────────────────────────────────────────────────────────

def strip_markdown(text: str) -> str:
    import re
    text = re.sub(r'```[^\n]*\n(.*?)```', r'\1', text, flags=re.DOTALL)
    text = re.sub(r'`([^`]+)`', r'\1', text)
    text = re.sub(r'^#{1,6}\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'\*\*([^*]+)\*\*', r'\1', text)
    text = re.sub(r'__([^_]+)__', r'\1', text)
    text = re.sub(r'\*([^*\n]+)\*', r'\1', text)
    text = re.sub(r'_([^_\n]+)_', r'\1', text)
    text = re.sub(r'^\s*[-*]\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'^\s*\d+\.\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'^>\s*', '', text, flags=re.MULTILINE)
    text = re.sub(r'^[-*_]{3,}\s*$', '', text, flags=re.MULTILINE)
    text = re.sub(r'!\[([^\]]*)\]\([^)]+\)', r'\1', text)
    text = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', text)
    return text.strip()

_PATH_RE = re.compile(r'(?:~|\.{0,2})/[\w.\-]+/[\w./\-]+|\b[\w\-]+\.(?:py|ts|tsx|js|jsx|json|md|sh|yml|yaml|toml|txt|html|css|sql|env)\b|https?://\S+')

def needs_formatting(text: str) -> bool:
    """Whether a reply is hard to follow by ear and should be rewritten by the
    format session. strip_markdown only removes symbols; it can't turn code,
    tables, or path-heavy text into something listenable."""
    if FORMAT_MODE == "off":
        return False
    if FORMAT_MODE == "always":
        return True
    if "●" in text or "```" in text:
        return True
    lines = text.splitlines()
    if sum(1 for l in lines if re.match(r'^\s*\|.*\|\s*$', l)) >= 2:
        return True
    if sum(1 for l in lines if re.match(r'^\s*(?:[-*]|\d+\.)\s+', l)) >= 5:
        return True
    if len(_PATH_RE.findall(text)) >= 3:
        return True
    return False

async def format_response(raw: str) -> str:
    """Rewrite a reply for listening via the format session (see format/CLAUDE.md)."""
    async with format_lock:
        if is_running(FORMAT_SESSION) and not claude_alive(FORMAT_SESSION):
            subprocess.run(["tmux", "kill-session", "-t", tmux_target(FORMAT_SESSION)], capture_output=True)
        if not is_running(FORMAT_SESSION):
            await ensure_trusted(FORMAT_SESSION, FORMAT_DIR)
            subprocess.run(["tmux", "new-session", "-d", "-s", FORMAT_SESSION, "-c", FORMAT_DIR])
            subprocess.run(["tmux", "send-keys", "-t", tmux_target(FORMAT_SESSION), "claude", "Enter"])
            await wait_for_claude_ready(FORMAT_SESSION, timeout=30)
        if not claude_alive(FORMAT_SESSION):
            print("[format] Claude is not running in the format session — returning raw text", flush=True)
            return raw

        log_path = session_log(FORMAT_SESSION)
        open(log_path, "w").close()

        tmp_input = "/tmp/format_input.txt"
        with open(tmp_input, "w") as f:
            f.write(raw)
        subprocess.run(["tmux", "load-buffer", tmp_input], capture_output=True)
        subprocess.run(["tmux", "paste-buffer", "-t", tmux_target(FORMAT_SESSION)], capture_output=True)
        await asyncio.sleep(0.2)
        await submit_input(FORMAT_SESSION)

        deadline = time.time() + 60
        while time.time() < deadline:
            await asyncio.sleep(0.5)
            try:
                with open(log_path) as f:
                    content = f.read()
            except FileNotFoundError:
                continue
            if "ENDENDENDENDEND" in content:
                result = content.split("ENDENDENDENDEND")[0].strip()
                asyncio.create_task(_restart_format_session())
                return result

        return raw


async def _restart_format_session():
    async with format_lock:
        subprocess.run(["tmux", "kill-session", "-t", tmux_target(FORMAT_SESSION)], capture_output=True)
        await ensure_trusted(FORMAT_SESSION, FORMAT_DIR)
        subprocess.run(["tmux", "new-session", "-d", "-s", FORMAT_SESSION, "-c", FORMAT_DIR])
        subprocess.run(["tmux", "send-keys", "-t", tmux_target(FORMAT_SESSION), "claude", "Enter"])
        await wait_for_claude_ready(FORMAT_SESSION, timeout=30)


# ── Screen endpoint ─────────────────────────────────────────────────────────

@app.get("/screen")
def screen(session: str = Query(...), start: int = Query(0), count: int = Query(80), _=Depends(verify_key)):
    """Return terminal scrollback. start=lines from bottom (0=most recent), count=number of lines."""
    if session not in load_sessions():
        raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
    if not is_running(session):
        raise HTTPException(status_code=503, detail="Session not running.")
    cmd = ["tmux", "capture-pane", "-t", tmux_target(session), "-p", "-S", str(-(start + count))]
    if start > 0:
        cmd += ["-E", str(-start)]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise HTTPException(status_code=503, detail="Failed to capture screen")
    return {"screen": result.stdout, "start": start, "count": count}


# ── Keypress endpoint ────────────────────────────────────────────────────────

ALLOWED_KEYS = {"Up", "Down", "Enter", "Escape"}

@app.post("/keypress")
def keypress(key: str = Query(...), session: str = Query(...), _=Depends(verify_key)):
    """Send a keypress to the session."""
    if session not in load_sessions():
        raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
    if key not in ALLOWED_KEYS:
        raise HTTPException(status_code=400, detail=f"Key must be one of: {ALLOWED_KEYS}")
    if not is_running(session):
        raise HTTPException(status_code=503, detail="Session not running.")
    tmux_key = "\x1b" if key == "Escape" else key
    result = subprocess.run(
        ["tmux", "send-keys", "-t", tmux_target(session), tmux_key, ""],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        raise HTTPException(status_code=503, detail="Failed to send key")
    if key == "Escape":
        with open(session_log(session), "a") as f:
            f.write("Request cancelled by user.\nENDENDENDENDEND\n")
    return {"ok": True, "key": key}


# ── Shell session endpoints ──────────────────────────────────────────────────

@app.get("/shell-sessions")
def shell_sessions(_=Depends(verify_key)):
    """Return list of all tmux sessions."""
    result = subprocess.run(
        ["tmux", "list-sessions", "-F", "#{session_name}"],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        return {"sessions": []}
    names = [s for s in result.stdout.strip().splitlines() if s]
    return {"sessions": names}


@app.get("/shell-screen")
def shell_screen(session: str = Query(...), start: int = Query(0), count: int = Query(80), _=Depends(verify_key)):
    """Return terminal output for any tmux session."""
    cmd = ["tmux", "capture-pane", "-t", tmux_target(session), "-p", "-S", str(-(start + count))]
    if start > 0:
        cmd += ["-E", str(-start)]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
    cursor_result = subprocess.run(
        ["tmux", "display-message", "-t", tmux_target(session), "-p", "#{cursor_x} #{cursor_y} #{pane_height}"],
        capture_output=True, text=True
    )
    cursor_x, cursor_y, pane_height = None, None, None
    if cursor_result.returncode == 0:
        parts = cursor_result.stdout.strip().split()
        if len(parts) == 3:
            cursor_x, cursor_y, pane_height = int(parts[0]), int(parts[1]), int(parts[2])
    return {"screen": result.stdout, "start": start, "count": count, "cursor_x": cursor_x, "cursor_y": cursor_y, "pane_height": pane_height}


@app.post("/shell-input")
def shell_input(session: str = Query(...), body: dict = Body(...), _=Depends(verify_key)):
    """Send text input to a tmux session. key= for special keys, raw=true to send without Enter."""
    text = body.get("text", "")
    key  = body.get("key", "")
    raw  = body.get("raw", False)
    if key:
        args = ["tmux", "send-keys", "-t", tmux_target(session), key, ""]
    elif raw:
        args = ["tmux", "send-keys", "-t", tmux_target(session), text, ""]
    else:
        args = ["tmux", "send-keys", "-t", tmux_target(session), text, "Enter"]
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        raise HTTPException(status_code=404, detail=f"Session '{session}' not found")
    return {"ok": True}


@app.post("/shell-create")
def shell_create(body: dict = Body(...), _=Depends(verify_key)):
    """Create a new tmux session, optionally starting in a given directory."""
    import os
    name = body.get("name", "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name required")
    start_dir = body.get("dir", "").strip()
    if not start_dir or not os.path.isdir(start_dir):
        start_dir = os.path.expanduser("~")
    result = subprocess.run(
        ["tmux", "new-session", "-d", "-s", name, "-c", start_dir],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        raise HTTPException(status_code=400, detail=f"Failed to create session: {result.stderr.strip()}")
    return {"ok": True, "name": name}


@app.delete("/shell-session")
def shell_delete(session: str = Query(...), _=Depends(verify_key)):
    """Kill a tmux shell session."""
    result = subprocess.run(
        ["tmux", "kill-session", "-t", tmux_target(session)],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        raise HTTPException(status_code=404, detail=f"Session not found or already closed: {result.stderr.strip()}")
    return {"ok": True, "name": session}


# ── Saved SSH connections ────────────────────────────────────────────────────
# No password is ever stored. The password is only used once, transiently, to
# install our shared access key (SSH_KEY_PATH) on the target — after that,
# every connection uses the key. Connecting reuses the shell-session machinery
# above: it's a tmux session like any other, just one that auto-runs `ssh`.

@app.get("/ssh-connections")
def list_ssh_connections(_=Depends(verify_key)):
    return {"connections": [_ssh_public(c) for c in load_ssh_connections()]}


@app.post("/ssh-connections")
def create_ssh_connection(body: dict = Body(...), _=Depends(verify_key)):
    name = body.get("name", "").strip()
    host = body.get("host", "").strip()
    user = body.get("user", "").strip()
    password = body.get("password", "")
    port = int(body.get("port") or 22)
    if not name or not host or not user:
        raise HTTPException(status_code=400, detail="name, host and user are required")
    if not password:
        raise HTTPException(status_code=400, detail="password is required to install the access key")
    install = _install_ssh_key(host, port, user, password)
    if not install["ok"]:
        raise HTTPException(status_code=400, detail=f"Could not install access key: {install['error']}")
    entry = {"id": uuid.uuid4().hex, "name": name, "host": host, "port": port, "user": user}
    conns = load_ssh_connections()
    conns.append(entry)
    save_ssh_connections(conns)
    return {"ok": True, "connection": _ssh_public(entry)}


@app.put("/ssh-connections")
def update_ssh_connection(id: str = Query(...), body: dict = Body(...), _=Depends(verify_key)):
    conns = load_ssh_connections()
    entry = next((c for c in conns if c["id"] == id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="Connection not found")
    for field in ("name", "host", "user"):
        value = body.get(field, "").strip()
        if value:
            entry[field] = value
    if body.get("port"):
        entry["port"] = int(body["port"])
    password = body.get("password", "")
    if password:
        install = _install_ssh_key(entry["host"], entry.get("port", 22), entry["user"], password)
        if not install["ok"]:
            raise HTTPException(status_code=400, detail=f"Could not install access key: {install['error']}")
    entry.pop("password_enc", None)  # drop any legacy stored password once this entry is touched
    save_ssh_connections(conns)
    return {"ok": True, "connection": _ssh_public(entry)}


@app.delete("/ssh-connections")
def delete_ssh_connection(id: str = Query(...), _=Depends(verify_key)):
    conns = load_ssh_connections()
    entry = next((c for c in conns if c["id"] == id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="Connection not found")
    _remove_ssh_key(entry)  # best-effort; proceed regardless of outcome
    save_ssh_connections([c for c in conns if c["id"] != id])
    return {"ok": True}


@app.post("/ssh-test")
def test_ssh_connection(body: dict = Body(...), _=Depends(verify_key)):
    """Quick connectivity check — doesn't open a tmux session. `id` tests a saved
    connection via its installed key; raw host/port/user/password tests with a
    password instead (used before the connection is even saved)."""
    id_ = body.get("id")
    if id_:
        entry = next((c for c in load_ssh_connections() if c["id"] == id_), None)
        if not entry:
            raise HTTPException(status_code=404, detail="Connection not found")
        return _ssh_check(
            ["ssh", "-i", SSH_KEY_PATH, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
             "-o", "ConnectTimeout=8", "-p", str(entry.get("port", 22)), f"{entry['user']}@{entry['host']}", "exit"],
        )
    host = body.get("host", "").strip()
    port = int(body.get("port") or 22)
    user = body.get("user", "").strip()
    password = body.get("password", "")
    if not host or not user:
        raise HTTPException(status_code=400, detail="host and user are required")
    env = os.environ.copy()
    env["SSHPASS"] = password
    return _ssh_check(
        ["sshpass", "-e", "ssh", "-o", "BatchMode=no", "-o", "StrictHostKeyChecking=accept-new",
         "-o", "ConnectTimeout=8", "-p", str(port), f"{user}@{host}", "exit"],
        env=env,
    )


def _ssh_pane_alive(session_name: str) -> bool:
    """True only if the pane's foreground process is still ssh (or sshpass, which
    doesn't exec() into ssh — it runs it as a child and stays as the reported
    foreground process) — i.e. the connection is actually active, not just that
    the tmux session exists (it still would after the ssh command inside it
    exited, e.g. on failure)."""
    if not is_running(session_name):
        return False
    result = subprocess.run(
        ["tmux", "display-message", "-t", tmux_target(session_name), "-p", "#{pane_current_command}"],
        capture_output=True, text=True,
    )
    return result.returncode == 0 and result.stdout.strip() in ("ssh", "sshpass")


@app.post("/ssh-connect")
def ssh_connect(id: str = Query(...), _=Depends(verify_key)):
    """Opens (or reattaches to) a tmux session that SSHes into a saved connection,
    using our installed access key — no password is stored or typed into the
    pane. Connections saved before the key-based switch still carry an encrypted
    password; those are migrated transparently here (key installed, password
    dropped) the first time they're used after the upgrade."""
    conns = load_ssh_connections()
    entry = next((c for c in conns if c["id"] == id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="Connection not found")
    if entry.get("password_enc"):
        password = _ssh_fernet.decrypt(entry["password_enc"].encode()).decode()
        if _install_ssh_key(entry["host"], entry.get("port", 22), entry["user"], password)["ok"]:
            entry.pop("password_enc", None)
            save_ssh_connections(conns)
    session_name = _ssh_session_name(entry)
    if not _ssh_pane_alive(session_name):
        if is_running(session_name):
            subprocess.run(["tmux", "kill-session", "-t", tmux_target(session_name)], capture_output=True)
        subprocess.run(
            ["tmux", "new-session", "-d", "-s", session_name, "-c", os.path.expanduser("~")],
            capture_output=True, text=True,
        )
        ssh_cmd = (
            f"ssh -i {shlex.quote(SSH_KEY_PATH)} -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "
            f"-p {int(entry.get('port', 22))} {shlex.quote(entry['user'])}@{shlex.quote(entry['host'])}"
        )
        subprocess.run(["tmux", "send-keys", "-t", tmux_target(session_name), ssh_cmd, "Enter"], capture_output=True)
    return {"ok": True, "session": session_name}


@app.post("/ssh-disconnect")
def ssh_disconnect(id: str = Query(...), _=Depends(verify_key)):
    """Kills the live tmux session for a saved connection, if any. The saved
    connection itself (and its password) is untouched — use DELETE /ssh-connections
    to remove that."""
    entry = next((c for c in load_ssh_connections() if c["id"] == id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="Connection not found")
    session_name = _ssh_session_name(entry)
    subprocess.run(["tmux", "kill-session", "-t", tmux_target(session_name)], capture_output=True)
    return {"ok": True}


# ── Auto-close idle sessions ────────────────────────────────────────────────

async def _idle_watcher():
    while True:
        await asyncio.sleep(60)
        now = time.time()
        known = set(load_sessions().keys())
        for session, ts in list(last_activity.items()):
            if session not in known:
                continue
            if now - ts > IDLE_TIMEOUT and is_running(session):
                print(f"[idle] closing inactive session: {session}", flush=True)
                stop_session(session)


# ── Weekly usage tracking ────────────────────────────────────────────────────
# Refreshed hourly in the background with a plain, non-interactive `claude -p
# "/usage"` call rather than per phone request — the weekly % barely moves
# between checks, and polling it from every /ask would also, ironically,
# spend a sliver of the budget it's reporting on.
CLAUDE_BIN = shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
WEEKLY_USAGE_RE = re.compile(r"Current week \(all models\): (\d+)% used")
usage_cache: dict = {"weekly_pct": None, "updated_at": 0.0}

async def _refresh_usage():
    while True:
        try:
            proc = await asyncio.create_subprocess_exec(
                CLAUDE_BIN, "-p", "/usage",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=60)
            m = WEEKLY_USAGE_RE.search(stdout.decode(errors="replace"))
            if m:
                usage_cache["weekly_pct"] = int(m.group(1))
                usage_cache["updated_at"] = time.time()
            else:
                print("[usage] couldn't find weekly line in /usage output", flush=True)
        except Exception as e:
            print(f"[usage] refresh failed: {e!r}", flush=True)
        await asyncio.sleep(3600)

@app.get("/usage")
def usage(_=Depends(verify_key)):
    return usage_cache


@app.on_event("startup")
async def startup():
    # Register already-running Claude sessions so idle watcher can track them
    known = set(load_sessions().keys())
    result = subprocess.run(["tmux", "ls", "-F", "#{session_name}"], capture_output=True, text=True)
    if result.returncode == 0:
        for name in result.stdout.strip().splitlines():
            if name in known:
                last_activity[name] = time.time()
    asyncio.create_task(_idle_watcher())
    asyncio.create_task(_refresh_usage())


# ── Health check ────────────────────────────────────────────────────────────

SERVER_VERSION = "1.1.2"

@app.get("/health")
def health():
    return {"status": "ok", "version": SERVER_VERSION, "stt": WHISPER_MODEL, "tts": "edge-tts"}
