"""What the app learns about him over time, and what it tells the developer.

- Notes: a day after he last worked on a document, a one-shot call to a small model (MEMORY_MODEL)
  reads that document's whole chat (with errors and waiting times) and writes a short note about
  him (preferences, habits, school facts) plus app problems it noticed. 5 notes fold into summary.md.
- Skills: what he can already do in the app, counted by plain code from the chats (no model call),
  only from SKILLS_FROM on (before that, the developer often did things for him). Something counts
  as learned after LEARN_TIMES uses on LEARN_DAYS different days. The agent gets "can already /
  still learning", so it stops explaining what he knows and gives a short tip for the rest.
- Problems: the note-taker writes app problems it noticed to problems.jsonl; the digest adds simple
  checks for likely bugs (errors, slow replies, a question asked twice, "save" typed while questions
  were open…).
- Digest: once a week a short report for the developer (no model call), in digest/.

Files (data/memory/): summary.md · notes.jsonl · archive/ · skills.json (edit "force": true/false on a
skill to override) · problems.jsonl · digest/<date>.md. Edit summary.md by hand if it gets something wrong.
"""
import asyncio
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone

from claude_agent_sdk import AssistantMessage, ClaudeAgentOptions, TextBlock, query

from . import config, jobs, track

log = logging.getLogger("gcmv.memory")
SUMMARY = config.MEMORY / "summary.md"
NOTES = config.MEMORY / "notes.jsonl"
ARCHIVE = config.MEMORY / "archive"
SKILLS = config.MEMORY / "skills.json"
PROBLEMS = config.MEMORY / "problems.jsonl"
DIGEST = config.MEMORY / "digest"
QUIET_HOURS = float(__import__("os").environ.get("GCMV_REFLECT_AFTER_HOURS", "24"))
FOLD_AT = 5
IST = timezone(timedelta(hours=5, minutes=30))
SKILLS_FROM = datetime(2027, 2, 5, tzinfo=IST).timestamp()  # the developer leaves home then
LEARN_TIMES, LEARN_DAYS = 6, 3
SLOW_SECONDS = 180  # his message → nothing from the agent for this long = worth a look
SKIPPED = "(skipped for now)"

STYLE = """Write in terse note form: keywords, `key: value` lines, abbreviations; no full sentences, no
pleasantries. Facts and observed behaviour, not judgements ("skipped save-location q 2x", not
"careless"). Add counts like (3/4) when something repeats. Only things useful for helping him next
time: his preferences (language, signature, folders, wording, layout), decisions he keeps making the
same way, how he works (types little, voice, what confused him, what he skips), school facts (names,
classes, exam dates, recurring notices). Do not record document contents beyond such facts."""

# id → (what it is, a short tip the agent can give)
SKILL_LIST = {
    "answer": ("answer a question by tapping", "tap an answer on the question at the bottom"),
    "skip": ("skip a question for now", "tap 'Skip for now' under a question to leave it for later"),
    "type": ("type a message", "type in the box at the bottom and tap the arrow"),
    "voice": ("speak instead of typing", "tap the mic, speak, tap again to stop, then send"),
    "photo": ("send a photo or file", "tap + at the bottom left for camera, photos or files"),
    "pen": ("mark the page with the pen", "tap the pen above the document and write on the page"),
    "open": ("open an existing file to change it", "on the home screen choose 'Edit existing file'"),
}
ALREADY_LEARNED = {"pen", "type", "answer", "photo"}  # he did these a lot before counting began


def _notes() -> list[dict]:
    if not NOTES.exists():
        return []
    return [json.loads(l) for l in NOTES.read_text().splitlines() if l.strip()]


def _write_notes(notes: list[dict]):
    NOTES.write_text("".join(json.dumps(n, ensure_ascii=False) + "\n" for n in notes))


def _day(t: float) -> str:
    return datetime.fromtimestamp(t, IST).strftime("%Y-%m-%d")


# ---- skills (plain code) -----------------------------------------------------------------
def _uses(e: dict) -> list[str]:
    """Which skills this one event shows him using."""
    t, out = e.get("type"), []
    if t == "qanswered":
        out.append("skip" if e.get("answer") == SKIPPED else "answer")
    elif t == "user" and not e.get("answer"):
        if e.get("opened"):
            out.append("open")
        else:
            photos = e.get("photos") or []
            marked = e.get("marked") or any("mark" in p.rsplit("/", 1)[-1] for p in photos)
            if marked:
                out.append("pen")
            if e.get("files") or [p for p in photos if "mark" not in p.rsplit("/", 1)[-1]]:
                out.append("photo")
            if (e.get("text") or "").strip():
                out.append("voice" if e.get("voice") else "type")
    return out


def skills() -> dict:
    """Count his uses of each skill (from SKILLS_FROM on) and write skills.json. Keeps manual "force"."""
    old = json.loads(SKILLS.read_text()).get("skills", {}) if SKILLS.exists() else {}
    seen = {k: {"count": 0, "days": set()} for k in SKILL_LIST}
    for job in jobs.all_jobs():
        for e in job.events():
            if e.get("t", 0) < SKILLS_FROM:
                continue
            for k in _uses(e):
                seen[k]["count"] += 1
                seen[k]["days"].add(_day(e["t"]))
    out = {}
    for k, (name, tip) in SKILL_LIST.items():
        n, days = seen[k]["count"], len(seen[k]["days"])
        force = old.get(k, {}).get("force")
        learned = force if isinstance(force, bool) else (k in ALREADY_LEARNED or (n >= LEARN_TIMES and days >= LEARN_DAYS))
        out[k] = {"name": name, "tip": tip, "count": n, "days": days, "learned": learned}
        if isinstance(force, bool):
            out[k]["force"] = force
    SKILLS.write_text(json.dumps({"counting_from": _day(SKILLS_FROM), "learned_after":
                                  f"{LEARN_TIMES} uses on {LEARN_DAYS} days", "skills": out}, indent=1) + "\n")
    return out


def _skills_now() -> dict:
    try:
        return json.loads(SKILLS.read_text())["skills"]
    except Exception:
        return {k: {"name": n, "tip": t, "learned": k in ALREADY_LEARNED} for k, (n, t) in SKILL_LIST.items()}


def context() -> str:
    """Block appended to the agent's system prompt."""
    summary = SUMMARY.read_text().strip() if SUMMARY.exists() else ""
    recent = [n for n in _notes() if not n.get("folded")]
    sk = _skills_now()
    can = [v["name"] for v in sk.values() if v.get("learned")]
    learning = [f"{v['name']} (tip: {v['tip']})" for v in sk.values() if not v.get("learned")]
    parts = ["\n\n# What he can already do in this app"]
    parts.append("Can already: " + ("; ".join(can) or "nothing for sure yet") + ". Never explain these.")
    if learning:
        parts.append("Still learning: " + "; ".join(learning) + ". When one of these would help him right now, "
                     "give the tip in one short line (with `show_where`), at most one tip per reply.")
    if summary or recent:
        parts.append("\n# Your private notes about him (from earlier documents; terse; may be imperfect)")
        if summary:
            parts.append(summary)
        for n in recent:
            parts.append(f"- [{time.strftime('%d %b', time.localtime(n['at']))}] {n['text']}")
        parts.append("Use these quietly. Choices he made the same way before are his decisions: reuse them and "
                     "say so in a few words, instead of asking again.")
    return "\n".join(parts)


# ---- the chat as text, and simple checks for likely bugs ---------------------------------
def transcript(job: jobs.Job, after: int = 0, limit: int = 24000) -> str:
    lines, last, per_q = [], None, set()
    for e in job.events(after):
        t, at = e.get("type"), e.get("t", 0)
        gap = f"[+{int(at - last)}s] " if last and at - last >= 60 else ""
        line = None
        if t == "user" and (e.get("text") or e.get("photos") or e.get("files") or e.get("opened")):
            att = f" [+{len(e.get('photos') or []) + len(e.get('files') or [])} file(s)]" if (e.get("photos") or e.get("files")) else ""
            how = " (pen marks)" if e.get("marked") else " (spoken)" if e.get("voice") else ""
            line = f"HE{how}: {e.get('text', '')}{att}" if not e.get("opened") else f"HE OPENED: {e.get('files')}"
        elif t == "assistant":
            line = f"AGENT: {e['text']}"
        elif t == "question":
            line = "\n".join(f"AGENT ASKS: {q.get('question')} {q.get('options') or ''}"
                             for q in e.get("questions") or [{"question": e.get("question"), "options": e.get("options")}])
        elif t == "qanswered":
            per_q.add(e.get("card"))
            line = f"HE ANSWERS: {e.get('answer')}"
        elif t == "qclosed":
            line = f"(agent closed a question: {e.get('why')})"
        elif t == "answered" and e.get("id") not in per_q:  # whole card at once (older chats)
            line = f"HE ANSWERS: {e.get('answers')}" + (f" / wrote: {e['message']}" if e.get("message") else "")
        elif t in ("error", "interrupted"):
            line = f"(APP {t.upper()}: {e.get('text')})"
        elif t == "saved":
            line = f"(saved to Nextcloud: {e.get('path')})"
        elif t == "preview":
            line = "(document built)"
        if line:
            lines.append(gap + line)
            last = at
    text = "\n".join(lines)
    if len(text) > limit:  # keep the start (what he wanted) and the end (how it went)
        text = text[: limit // 3] + "\n…\n" + text[-(limit * 2 // 3):]
    return text


def checks(job: jobs.Job, since: float = 0) -> list[dict]:
    """Free checks for things that may be bugs or design problems (for the developer)."""
    found, asked, waiting_since, open_qs = [], {}, None, 0
    for e in job.events():
        if e.get("t", 0) < since:
            if e.get("type") == "question":  # still needed to spot a repeated question
                for q in e.get("questions") or []:
                    asked[(q.get("question") or "").strip().lower()] = 1
            continue
        t = e.get("type")
        if t in ("error", "interrupted"):
            found.append(("app " + t, e.get("text", "")))
        elif t == "user" and not e.get("answer"):
            text = (e.get("text") or "").strip().lower()
            if open_qs and text in ("save", "save it", "save this", "save please", "please save"):
                found.append(("typed save while questions were open", text))
            if (len(text) <= 25 and text.endswith("?")) or any(w in text for w in ("what now", "what next", "what should i do", "how do i")):
                found.append(("he asked / seemed lost", e.get("text", "")))
            waiting_since = waiting_since or e["t"]
        if t == "assistant" and any(w in (e.get("text") or "").lower() for w in ("i can't", "i cannot", "not able to", "unable to")):
            found.append(("agent could not do something", e.get("text", "")))
        if t in ("assistant", "question", "preview") and waiting_since:
            if e["t"] - waiting_since > SLOW_SECONDS:
                found.append(("slow reply", f"{int(e['t'] - waiting_since)} s"))
            waiting_since = None
        if t == "question":
            open_qs += len(e.get("questions") or [])
            for q in e.get("questions") or []:
                k = (q.get("question") or "").strip().lower()
                if k in asked:
                    found.append(("same question asked again", q.get("question")))
                asked[k] = 1
        elif t in ("qanswered", "qclosed"):
            open_qs = max(0, open_qs - 1)
    if not since and not any(e.get("type") == "user" for e in job.events()) and job.updated < time.time() - 86400:
        found.append(("empty document (he never sent anything)", ""))
    return [{"job": job.id, "title": job.title, "kind": k, "detail": str(d)[:200]} for k, d in found]


def _add_problems(items: list[dict]):
    if items:
        with PROBLEMS.open("a") as f:
            f.write("".join(json.dumps(i, ensure_ascii=False) + "\n" for i in items))


def _problems(since: float = 0) -> list[dict]:
    if not PROBLEMS.exists():
        return []
    return [p for p in (json.loads(l) for l in PROBLEMS.read_text().splitlines() if l.strip()) if p["at"] >= since]


# ---- notes (one small-model call per finished document) --------------------------------------
async def _ask(prompt: str) -> str:
    opts = ClaudeAgentOptions(model=config.MEMORY_MODEL, tools=[], setting_sources=[], max_turns=1,
                              cli_path=config.CLAUDE_CLI, system_prompt="You keep concise private notes.")
    out = []
    async for m in query(prompt=prompt, options=opts):
        if isinstance(m, AssistantMessage):
            out += [b.text for b in m.content if isinstance(b, TextBlock)]
    return "\n".join(out).strip()


def split_reply(reply: str) -> tuple[str, str]:
    """The note-taker's answer → (note about him, lines about the app). The small model does not always
    write the headings exactly: "APP:", "**APP**" and "**Part 2: App**" all occur."""
    note, *app = re.split(r"(?m)^[ \t#*]*(?:APP\b(?! ERROR)|Part 2:[ \t]*App\b)[*: \t]*", reply, maxsplit=1)
    note = re.sub(r"(?m)^[ \t#*]*(?:Part 1:[ \t]*)?(?:NOTE|Notes)\b[*: \t]*", "", note)
    return note.strip(), "".join(app).strip()


async def reflect(job: jobs.Job) -> str | None:
    """Write one note about this document's chat, and record problems. Returns the note (or None)."""
    events = job.events(job.reflected_seq)
    if not any(e.get("type") in ("user", "answered", "qanswered") for e in events):
        return None
    meta = f"Document: {job.title} · template {job.template} · {job.format}"
    reply = await _ask(
        f"You are the assistant that helped an elderly school headmaster (new to computers) make a document "
        f"in a document app. Here is the whole chat ([+Ns] = seconds since the line before; APP ERROR lines "
        f"are failures he saw):\n\n{meta}\n\n{transcript(job, job.reflected_seq)}\n\n"
        f"What you already remember about him:\n{context()}\n\n"
        f"Reply in two parts.\nNOTE: at most 100 words with what you learned that is not already remembered. "
        f"{STYLE} If nothing new, write: nothing new\n"
        f"APP: up to 3 short lines about the app itself, for its developer: something that went wrong or was "
        f"slow, something that confused him, or something he wanted that the app could not do. If none: none"
    )
    job.reflected_seq = events[-1]["seq"] if events else job.reflected_seq
    job.save(touch=False)
    note, app = split_reply(reply)
    app_lines = [x for x in (line.strip(" -•*") for line in app.splitlines()) if x and x.lower() != "none"]
    _add_problems([{"at": time.time(), "job": job.id, "title": job.title, "kind": "noticed", "detail": l[:300]}
                   for l in app_lines[:3]])
    if not note or note.lower().startswith("nothing new"):
        return None
    notes = _notes()
    notes.append({"job": job.id, "at": time.time(), "text": " ".join(note.split())[:900]})
    _write_notes(notes)
    return note


async def fold() -> bool:
    """Fold the unfolded notes into the summary once there are enough of them."""
    notes = _notes()
    fresh = [n for n in notes if not n.get("folded")]
    if len(fresh) < FOLD_AT:
        return False
    old = SUMMARY.read_text().strip() if SUMMARY.exists() else ""
    new = await _ask(
        "Merge these private notes about a school headmaster into ONE updated summary of at most 200 words.\n\n"
        f"Current summary:\n{old or '(none)'}\n\nNew notes:\n" + "\n".join(f"- {n['text']}" for n in fresh) +
        f"\n\n{STYLE}\nUse short sections: prefs and usual decisions · how he works · school facts · still unclear. "
        "Keep counts and update them. Drop anything newer notes contradict; drop one-off events unless they "
        "matter. Stay under 200 words: shorten older points. Reply with the summary only."
    )
    if not new:
        return False
    ARCHIVE.mkdir(exist_ok=True)
    if old:
        (ARCHIVE / f"summary-{time.strftime('%Y%m%d-%H%M%S')}.md").write_text(old)
    SUMMARY.write_text(new.strip() + "\n")
    for n in notes:
        n["folded"] = True
    _write_notes(notes)
    return True


# ---- weekly digest for the developer (plain code) -------------------------------------------
def digest(now: float | None = None, force: bool = False) -> str | None:
    """Write digest/<date>.md about the last 7 days, once a week. Returns its path."""
    now = now or time.time()
    DIGEST.mkdir(exist_ok=True)
    last = max((p.stem for p in DIGEST.glob("*.md")), default="")
    if not force and last and datetime.strptime(last, "%Y-%m-%d").replace(tzinfo=IST).timestamp() > now - 7 * 86400:
        return None
    since = now - 7 * 86400
    worked = [j for j in jobs.all_jobs() if j.updated >= since]
    msgs = sum(1 for j in worked for e in j.events() if e.get("t", 0) >= since and e.get("type") == "user")
    saved = sum(1 for j in worked for e in j.events() if e.get("t", 0) >= since and e.get("type") == "saved")
    out = [f"# Week to {_day(now)}", "",
           f"Documents worked on: {len(worked)} · his messages: {msgs} · saves: {saved}", ""]
    found = [p for j in worked for p in checks(j, since)] + _problems(since)
    out += ["## Possible problems (checks + what the note-taker noticed)"]
    out += [f"- {p['kind']}: {p['detail']} — {p.get('title', p['job'])}" for p in found] or ["- none found"]
    out += [""]
    sk = skills()
    out += ["## What he can do (counting from " + _day(SKILLS_FROM) + ")"]
    out += [f"- {'✓' if v['learned'] else '…'} {v['name']} ({v['count']}× on {v['days']} days)" for v in sk.values()]
    new_notes = [n for n in _notes() if n["at"] >= since]
    if new_notes:
        out += ["", "## New notes about him"] + [f"- {n['text']}" for n in new_notes]
    if used := track.counts(since):
        out += ["", "## How he used the app (details: manage.py track)", *used]
    path = DIGEST / f"{_day(now)}.md"
    path.write_text("\n".join(out) + "\n")
    return str(path)


async def run_once() -> list[str]:
    done = []
    cutoff = time.time() - QUIET_HOURS * 3600
    for job in jobs.all_jobs():
        if job.updated > cutoff:
            continue
        evs = job.events(job.reflected_seq)
        if not evs:
            continue
        try:
            if await reflect(job):
                done.append(job.id)
        except Exception as e:
            log.warning("reflection on %s failed: %r", job.id, e)
    try:
        await fold()
    except Exception as e:
        log.warning("folding notes failed: %r", e)
    try:
        skills()
        if (p := digest()):
            log.info("weekly digest: %s", p)
    except Exception as e:
        log.warning("skills/digest failed: %r", e)
    return done


async def loop():
    while True:
        await asyncio.sleep(10 * 60)
        try:
            done = await run_once()
            if done:
                log.info("reflected on %s", ", ".join(done))
        except Exception as e:
            log.warning("memory loop: %r", e)
        await asyncio.sleep(50 * 60)
