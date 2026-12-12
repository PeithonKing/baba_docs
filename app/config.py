"""Settings, read from environment (optionally a .env file in the project root)."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load_dotenv():
    f = ROOT / ".env"
    if not f.exists():
        return
    for line in f.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            v = v.strip()
            if v[:1] in "\"'" and v[:1] and v.find(v[0], 1) > 0:  # quoted: take what's inside
                v = v[1:v.find(v[0], 1)]
            else:  # unquoted: drop a trailing "  # comment"
                v = v.split(" #", 1)[0].strip()
            os.environ.setdefault(k.strip(), v)


_load_dotenv()

# Everything happens in Indian time (dates on documents, "today", file times), whatever the machine says.
os.environ["TZ"] = "Asia/Kolkata"
__import__("time").tzset()

TEMPLATES = ROOT / "templates"
FONTS = TEMPLATES / "fonts"
ASSETS = ROOT / "assets"
# Files that override assets/ (the signature, pulled from Nextcloud; never in git)
ASSET_OVERRIDES = Path(os.environ.get("GCMV_DATA", ROOT / "data")) / "assets"
WEB = ROOT / "web"
DATA = Path(os.environ.get("GCMV_DATA", ROOT / "data"))
JOBS = DATA / "jobs"
DEVICES = DATA / "devices.json"

MODEL = os.environ.get("GCMV_MODEL", "claude-sonnet-5-5")
MEMORY_MODEL = os.environ.get("GCMV_MEMORY_MODEL", "claude-haiku-5-5")  # the background notes (memory.py): cheap
# Context size (tokens) above which the session is compacted once the agent is free (turn finished).
# Images and old turns are dropped; a summary stays. Claude Code's own auto-compact (inside a turn)
# is a safety net at a larger size, see AUTO_COMPACT_WINDOW.
COMPACT_AT = int(os.environ.get("GCMV_COMPACT_AT", "100000"))
AUTO_COMPACT_WINDOW = os.environ.get("GCMV_AUTO_COMPACT_WINDOW", "200000")
CLAUDE_CLI = os.environ.get("GCMV_CLAUDE_CLI") or None  # None → SDK's bundled CLI

# Whose taps are kept (app/track.py): his devices only, so testing by his family is not counted.
TRACK_DEVICES = {d.strip() for d in os.environ.get("GCMV_TRACK_DEVICES", "baba-tab,father-phone").split(",") if d.strip()}

# Device guard: "auto" (only for requests arriving via Cloudflare / https / public host),
# "always", or "off".
GUARD_MODE = os.environ.get("GCMV_GUARD", "auto").lower()
PUBLIC_HOSTS = {h.strip().lower() for h in os.environ.get("GCMV_PUBLIC_HOSTS", "").split(",") if h.strip()}

TYPST = os.environ.get("GCMV_TYPST", "typst")
SOFFICE = os.environ.get("GCMV_SOFFICE", "soffice")
# Optional Collabora for docx→pdf previews when soffice is absent, e.g. http://localhost:9980
COLLABORA_URL = os.environ.get("GCMV_COLLABORA_URL", "")

NEXTCLOUD_URL = os.environ.get("NEXTCLOUD_URL", "")
NEXTCLOUD_USER = os.environ.get("NEXTCLOUD_USER", "asish")
NEXTCLOUD_APP_PASSWORD = os.environ.get("NEXTCLOUD_APP_PASSWORD", "")
NEXTCLOUD_FOLDER = os.environ.get("NEXTCLOUD_FOLDER", "School Documents").strip("/")
# The headmaster's signature lives in his Nextcloud (not in git); the server keeps a cached copy.
NEXTCLOUD_SIGNATURE_PATH = os.environ.get("NEXTCLOUD_SIGNATURE_PATH", "School Documents/Signature/signature.png")
if NEXTCLOUD_SIGNATURE_PATH.endswith(".b64.txt"):  # old setting: the signature is a plain PNG now
    NEXTCLOUD_SIGNATURE_PATH = NEXTCLOUD_SIGNATURE_PATH.rsplit("/", 1)[0] + "/signature.png"
# Each saved document's source (typst / content / photos) is zipped here, so it can be edited again.
NEXTCLOUD_SOURCES = os.environ.get("NEXTCLOUD_SOURCES", ".sources").strip("/")
# Address his browser uses to open Nextcloud (the server may talk to it on a LAN/localhost URL).
NEXTCLOUD_PUBLIC_URL = os.environ.get("NEXTCLOUD_PUBLIC_URL", "")

MEMORY = DATA / "memory"  # what the agent has learned about him over time (see memory.py)
# Reasoning effort and permission mode for the agent's Claude Code session
EFFORT = os.environ.get("GCMV_EFFORT", "medium")
PERMISSION_MODE = os.environ.get("GCMV_PERMISSION_MODE", "auto")

for d in (DATA, JOBS, ASSET_OVERRIDES, MEMORY):
    d.mkdir(parents=True, exist_ok=True)
