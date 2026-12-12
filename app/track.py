"""How he uses the app: what web/track.js sends, kept in data/track/ on this server only.

It holds which control was tapped on which screen, pen / share / zoom counts and errors; never typed
words, document text or file names. One JSON line per action, one file per day, dropped after
KEEP_DAYS. `timeline()` turns it into a short readable story (manage.py track), `counts()` feeds the
weekly digest. No model is used here.
"""
import json
import time
from collections import Counter
from datetime import datetime, timedelta, timezone

from . import config, jobs

DIR = config.DATA / "track"
KEEP_DAYS = 90
IST = timezone(timedelta(hours=5, minutes=30))
KEYS = {"at", "e", "s", "q", "tab", "pen", "w", "label", "off", "via", "how", "n", "strokes", "erased", "at_line"}
GAP = 15 * 60  # a new sitting after this much quiet


def _day(t: float) -> str:
    return datetime.fromtimestamp(t, IST).strftime("%Y-%m-%d")


def record(device: str, items: list) -> int:
    """Append what one device sent. Unknown keys and long values are dropped."""
    now = time.time()
    lines = []
    for item in items[:200]:
        if not isinstance(item, dict) or not isinstance(item.get("at"), (int, float)):
            continue
        row = {k: v[:60] if isinstance(v, str) else v for k, v in item.items()
               if k in KEYS and isinstance(v, (str, int, float))}
        row["at"] = min(row["at"] / 1000, now)
        row["d"] = device
        lines.append(json.dumps(row, ensure_ascii=False))
    if not lines:
        return 0
    DIR.mkdir(parents=True, exist_ok=True)
    f = DIR / f"{_day(now)}.jsonl"
    if not f.exists():
        oldest = _day(now - KEEP_DAYS * 86400)
        for old in DIR.glob("*.jsonl"):
            if old.stem < oldest:
                old.unlink()
    with f.open("a") as out:
        out.write("\n".join(lines) + "\n")
    return len(lines)


def rows(since: float) -> list[dict]:
    out = []
    for f in sorted(DIR.glob("*.jsonl")):
        if f.stem < _day(since):
            continue
        for line in f.read_text().splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row["at"] >= since:
                out.append(row)
    return sorted(out, key=lambda r: r["at"])


def _sittings(items: list[dict]):
    last: dict[str, list] = {}
    for r in items:
        cur = last.get(r["d"])
        if cur and r["at"] - cur[-1]["at"] <= GAP:
            cur.append(r)
        else:
            if cur:
                yield cur
            last[r["d"]] = [r]
    yield from last.values()


def _server_side(job_ids: set, start: float, end: float) -> list[dict]:
    """What the app itself did meanwhile (kinds only, never words): a question card appeared, a
    file was saved, the agent replied, something failed."""
    kinds = {"question": "app: question card shown", "saved": "app: saved to Nextcloud",
             "assistant": "app: agent replied", "error": "app: ERROR shown", "preview": "app: document updated"}
    out = []
    for jid in job_ids:
        try:
            events = jobs.load(jid).events()
        except Exception:
            continue
        out += [{"at": e["t"], "app": kinds[e["type"]]} for e in events
                if e.get("type") in kinds and start <= e.get("t", 0) <= end + 60]
    return out


def _line(r: dict) -> str:
    if "app" in r:
        return r["app"]
    text = r["e"]
    if r.get("w"):
        text += f" {r['w']}"
    if r.get("label"):
        text += f" “{r['label']}”"
    if r.get("via"):
        text += f" (by {r['via']})"
    if r.get("how") == "reload":
        text += " (reload)"
    for k in ("n", "strokes", "erased"):
        if r.get(k):
            text += f" {k}={r[k]}"
    if r.get("off"):
        text += " (greyed out)"
    return text


def _trouble(sitting: list[dict]) -> list[str]:
    found = []
    taps = [r for r in sitting if r.get("e") == "tap"]
    for i in range(len(taps) - 2):
        a, c = taps[i], taps[i + 2]
        if a.get("w") == taps[i + 1].get("w") == c.get("w") and c["at"] - a["at"] < 6:
            found.append(f"same control tapped 3× quickly ({a.get('w')})")
    n = Counter(r.get("e") for r in sitting)
    if n["dead tap"] >= 3:
        found.append(f"{n['dead tap']} taps on nothing")
    for what in ("error", "share failed", "share cancelled", "network lost"):
        if n[what]:
            found.append(f"{what} ×{n[what]}")
    backs = sum(1 for r in sitting if r.get("via") == "back button")
    if backs:
        found.append(f"Back button ×{backs}")
    for a, b in zip(sitting, sitting[1:]):
        if a.get("q") and b["at"] - a["at"] > 120 and b.get("e") != "came back":
            found.append(f"{int((b['at'] - a['at']) // 60)} min pause with a question open")
    return list(dict.fromkeys(found))


def timeline(days: float = 7) -> str:
    out = []
    for s in _sittings(rows(time.time() - days * 86400)):
        start, end = s[0]["at"], s[-1]["at"]
        docs = {r["s"].split()[1] for r in s if " " in r.get("s", "")}
        head = datetime.fromtimestamp(start, IST).strftime("%a %d %b %H:%M")
        out.append(f"\n== {head} · {s[0]['d']} · {int((end - start) // 60)} min ==")
        if trouble := _trouble(s):
            out.append("!! " + "; ".join(trouble))
        screen, shown = None, ()
        for r in sorted(s + _server_side(docs, start, end), key=lambda r: r["at"]):
            if "app" not in r:
                if r.get("s") != screen:
                    screen = r.get("s")
                    out.append(f"[{screen}]")
                now = (r.get("q"), r.get("tab"), r.get("pen"))
                extra = ""
                if now != shown:
                    shown = now
                    extra = " {" + ", ".join(x for x in (now[0] and f"question {now[0]}", now[1] and f"{now[1]} tab",
                                                        now[2] and "pen mode") if x) + "}"
                    extra = "" if extra == " {}" else extra
            else:
                extra = ""
            out.append(f"{datetime.fromtimestamp(r['at'], IST):%H:%M:%S} {_line(r)}{extra}")
    return "\n".join(out).strip() or "(nothing recorded)"


def counts(since: float) -> list[str]:
    """Lines for the weekly digest."""
    items = rows(since)
    if not items:
        return []
    n = Counter()
    for r in items:
        e, w = r.get("e"), r.get("w", "")
        if e == "tap" and w.startswith(("dl-", "share-")) and w.endswith(("pdf", "docx")):
            n[("download " if w.startswith("dl-") else "share chosen ") + w.split("-")[1]] += 1
        elif e == "tap" and w in ("print", "pen-send", "pen-cancel", "sync"):
            n[{"print": "print", "pen-send": "pen marks sent", "pen-cancel": "pen cancel tapped", "sync": "save/open button"}[w]] += 1
        elif e in ("pen opened", "mic on", "dead tap", "pinch zoom", "document zoom", "error", "shared", "share cancelled"):
            n[e] += 1
        if r.get("via") == "back button":
            n["Back button"] += 1
    sittings = list(_sittings(items))
    return [f"- sittings: {len(sittings)} ({', '.join(f'{d} {c}' for d, c in Counter(s[0]['d'] for s in sittings).items())})"] + [
        f"- {k}: {v}" for k, v in sorted(n.items())]
