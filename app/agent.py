"""One live Claude agent per job, driven by the Claude Agent SDK.

The SDK runs the Claude Code CLI (logged in on this machine) as a subprocess in the job's work
folder, in auto permission mode (a classifier approves each action) with Bash available. How it
should behave is set by the prompt (prompt.md + the template's GUIDE.md), not by hard limits.
Our own tools (questions, builds, Nextcloud) run in-process via an SDK MCP server and talk to
the web UI through the job's event stream.
"""
import asyncio
import contextlib
import json
import logging
import os
import sys
import time
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolUseBlock,
    create_sdk_mcp_server,
    tool,
)

from . import config, jobs, memory, nextcloud, render, sources
from .jobs import Job, load

log = logging.getLogger("gcmv.agent")
PROMPT = (Path(__file__).parent / "prompt.md").read_text()
BUILTIN = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"]
IDLE_SECONDS = 30 * 60
COMPACT = ("/compact Keep: which document this is and its current state (file names in the working folder, "
           "where it is saved in his Nextcloud), every decision he made and his preferences, the questions still "
           "open on his screen (with their ids) and what he answered, and what is left to do. Do not keep image "
           "details: changes from his photos and pen marks are already in the document; look at the files again "
           "if needed.")
DOC_EXT = {".pdf", ".docx"}

# Friendly activity lines for the chat (what he sees while Claude works)
ACTIVITY = {
    "Read": "Reading…",
    "Write": "Writing…",
    "Edit": "Making changes…",
    "Bash": "Working on it…",
    "Glob": "Looking…",
    "Grep": "Looking…",
    "mcp__gcmv__compile_pdf": "Making the PDF…",
    "mcp__gcmv__render_docx": "Making the Word file…",
    "mcp__gcmv__show_document": "Getting the document ready…",
    "mcp__gcmv__convert": "Opening the file…",
    "mcp__gcmv__nc_list": "Looking in Nextcloud…",
    "mcp__gcmv__nc_search": "Looking in Nextcloud…",
    "mcp__gcmv__nc_download": "Opening from Nextcloud…",
    "mcp__gcmv__nc_save": "Saving to Nextcloud…",
    "mcp__gcmv__nc_move": "Moving in Nextcloud…",
    "mcp__gcmv__nc_delete": "Removing from Nextcloud…",
}


def _killed(e: BaseException) -> bool:
    """CLI subprocess ended by a signal (SIGTERM/SIGINT/SIGKILL), i.e. a server stop, not a real failure."""
    if isinstance(e, asyncio.CancelledError):
        return True
    code = getattr(e, "exit_code", None)
    return code in (130, 137, 143, -2, -9, -15)


def _text(s: str, error: bool = False) -> dict:
    return {"content": [{"type": "text", "text": s}], "is_error": error}


SKIPPED = "(skipped for now)"  # the answer sent by the app's own "Skip for now" button


def format_answers(questions: list[dict], answers: list, message: str = "", only: list | None = None) -> str:
    """His answers to a question card (or just the questions numbered in `only`), as text for the agent."""
    lines = []
    for i, q in enumerate(questions):
        if only is not None and i not in only:
            continue
        a = answers[i] if i < len(answers) else None
        if isinstance(a, list):
            a = ", ".join(str(x) for x in a if str(x).strip())
        a = (str(a).strip() if a is not None else "") or "(not answered)"
        lines.append(f"{i + 1}. {q.get('question', '')}\n   → {a}")
    out = "His answers:\n" + "\n".join(lines)
    if message:
        out += f"\n\nInstead of finishing the questions he wrote this message:\n<<<\n{message}\n>>>"
    return out


def card_answers(card: dict) -> list:
    """One entry per question: his answer, or why the agent closed it, or None if still open."""
    a, c = card.get("answers") or {}, card.get("closed") or {}
    return [a.get(str(i)) if str(i) in a else (f"(closed: {c[str(i)]})" if str(i) in c else None)
            for i in range(len(card["questions"]))]


def card_open(card: dict) -> list[int]:
    return [i for i, x in enumerate(card_answers(card)) if x is None]


class AgentSession:
    def __init__(self, job: Job):
        self.job_id = job.id
        self.client: ClaudeSDKClient | None = None
        self.subscribers: set[asyncio.Queue] = set()
        self.turn_lock = asyncio.Lock()
        self.busy = False
        self.answer: asyncio.Future | None = None
        self.last_used = time.time()
        self.task: asyncio.Task | None = None
        self.shutting_down = False  # server is stopping: not an error, keep the open question
        self.live_card: str | None = None  # id of the card the agent is waiting on right now
        self.inbox: list[str] = []  # things he sent while the agent was working (not waiting on him)
        self.compacting = False  # shrinking the context after a turn (silent unless he sends something)

    # ---- events -----------------------------------------------------------
    @property
    def job(self) -> Job:
        return load(self.job_id)

    def emit(self, ev: dict) -> dict:
        ev = self.job.append_event(ev)
        for q in list(self.subscribers):
            q.put_nowait(ev)
        return ev

    def _local(self, rel: str) -> Path:
        work = self.job.work.resolve()
        p = Path(rel)
        return (p if p.is_absolute() else work / p).resolve()

    # ---- tools ------------------------------------------------------------
    def _tools(self):
        Q = {
            "type": "object",
            "properties": {
                "question": {"type": "string", "description": "Short, plain question."},
                "type": {"type": "string", "enum": ["choice", "date", "time"],
                         "description": "choice (default): tap an option. date: he picks a day on a calendar; "
                         "the answer comes as e.g. 'Thursday, 19 November 2026'. time: a clock, answer like '3:00 PM'. "
                         "For date/time, options are optional quick picks shown above the picker."},
                "why": {"type": "string", "description": "Optional one short line under the question: why it matters."},
                "options": {"type": "array", "items": {"type": "string"}, "maxItems": 6,
                            "description": "2–4 short tap-able answers. Leave empty only if he must type. "
                            "Never add a 'skip' / 'later' / 'you decide' option: the app adds 'Skip for now' itself."},
                "multiple": {"type": "boolean", "description": "He may pick several options."},
                "other": {"type": "boolean", "description": "Add 'Other (write below)' so he can type his own answer."},
                "point_at": {"type": "string", "description": "Exact text on the current document page to circle "
                             "in red while this question is shown (e.g. the date). Optional."},
                "on": {"type": "string", "enum": ["new", "original"],
                       "description": "Which document point_at refers to (default: new)."},
            },
            "required": ["question"],
        }

        @tool(
            "ask_user",
            "Ask the headmaster one or more questions on a tap-able card and wait for all his answers. "
            "He sees them one at a time (all open questions are shown together at the bottom of his chat) and "
            "each answer reaches you as soon as he taps it. Use for EVERY question to him. Every question automatically gets a "
            f"'Skip for now' button; a skipped question comes back as {SKIPPED}: carry on without it (make a "
            "visible choice or leave a gap like [date?]) and do not ask it again straight away.",
            {
                "type": "object",
                "properties": {
                    "questions": {"type": "array", "items": Q, "minItems": 1, "maxItems": 12},
                    "intro": {"type": "string", "description": "Optional one line shown above the card."},
                },
                "required": ["questions"],
            },
        )
        async def ask_user(args: dict[str, Any]):
            qs = args.get("questions") or ([{k: args[k] for k in ("question", "options") if k in args}]
                                           if args.get("question") else [])
            if not qs:
                return _text("Give at least one question.", True)
            for q in qs:
                q["options"] = [str(o) for o in (q.get("options") or [])]
                if q.get("type") in ("date", "time"):
                    q["other"] = False
                elif not q["options"]:
                    q["other"] = True
            card = {"id": "c" + os.urandom(4).hex(), "questions": qs, "intro": args.get("intro") or "",
                    "answers": {}, "closed": {}}
            job = self.job
            job.open_cards.append(card)
            job.save()
            self.answer = asyncio.get_running_loop().create_future()
            self.live_card = card["id"]
            self.emit({"type": "question", **card})
            if self.inbox:  # he already sent something while you were working: hand it over now
                self.answer.set_result({"kind": "message", "text": self._take_inbox()})
            try:
                got = await self.answer
            finally:
                self.answer, self.live_card = None, None
            if got["kind"] == "answers":
                return _text(format_answers(qs, got["answers"], got.get("message") or ""))
            job = self.job
            now = next((c for c in job.open_cards if c["id"] == card["id"]), card)
            now["sent"] = sorted(int(k) for k in now.get("answers", {}))  # all listed below
            job.save(touch=False)
            so_far = [(q, a) for q, a in zip(qs, card_answers(now)) if a is not None]
            part = ("So far he answered:\n" + "\n".join(f"- {q.get('question')} → {a}" for q, a in so_far) + "\n\n"
                    if so_far else "")
            rest = ", ".join(f"{card['id']}.{i + 1}" for i in card_open(now))
            meanwhile = " Meanwhile he sent this:\n\n" + got["text"] if got["kind"] == "message" else ""
            return _text(
                f"{part}The rest of these questions ({rest}) are not answered yet. They stay open on his screen and he can "
                "answer them whenever he likes (each answer will reach you then) — do not ask them again." + meanwhile)

        @tool("show_where", "Make one button on his screen glow yellow for a few seconds, to show him where "
              "to tap (e.g. when you tell him he can mark the page with his pen, or where the saved file opens). "
              "Use when it helps him learn, not every time.",
              {"type": "object", "properties": {"target": {"type": "string", "enum": [
                  "pen", "photo", "mic", "send", "download", "share", "print", "saved", "questions", "document",
                  "original", "zoom"], "description": "pen = mark the page; photo = the + button for photos/files; "
                  "mic = voice typing; saved = the 'Saved' button that opens the file in his Nextcloud; "
                  "questions = the open questions; document = the document pages; original = switch to "
                  "the original file."}}, "required": ["target"]})
        async def show_where(args: dict[str, Any]):
            self.emit({"type": "where", "target": args["target"]})
            return _text("It is glowing on his screen now.")

        @tool("open_questions", "List the questions still open on his screen (with ids like 'c1a2b3c4.2') and "
              "what he already answered on those cards. You normally know this yourself; use it only to check, "
              "e.g. before asking something new after a long gap.", {"type": "object", "properties": {}})
        async def open_questions(args: dict[str, Any]):
            return _text(self.open_list() or "No questions are open.")

        @tool("close_questions", "Close questions that are still open on his screen because you already know "
              "the answer some other way (e.g. he typed it) or they no longer matter. ids look like 'c1a2b3c4.2' "
              "(card id . question number), as given when you asked or by open_questions; [\"all\"] closes every "
              "open question (e.g. he says to dismiss them, or you are about to ask them afresh). In his chat "
              "they only fold away as 'not needed' and `why` is not shown: if he should know, say it.",
              {"type": "object", "properties": {
                  "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1},
                  "why": {"type": "string", "description": "A few plain words, e.g. 'you said Letterhead'."}},
               "required": ["ids", "why"]})
        async def close_questions(args: dict[str, Any]):
            done, bad = self.close_questions(args["ids"], args.get("why") or "no longer needed")
            msg = (f"Closed: {', '.join(done)}." if done else "Nothing closed.") + (
                f" Not open (already answered or unknown): {', '.join(bad)}." if bad else "")
            return _text(msg, not done)

        @tool("compile_pdf", "Build the PDF from a typst source file in the working folder (default main.typ). "
              "Returns errors to fix, or success. The new PDF is shown to him automatically.",
              {"type": "object", "properties": {"file": {"type": "string"}}})
        async def compile_pdf(args: dict[str, Any]):
            ok, msg = await render.compile_pdf(self.job, args.get("file") or "main.typ")
            if ok:
                self._preview("pdf")
            return _text(msg, not ok)

        @tool("render_docx", "Build the Word document from a content JSON file in the working folder "
              "(default content.json) using this template's Word layout (or `layout`: letterhead | blank, in an "
              "edit job). A preview is shown to him automatically.",
              {"type": "object", "properties": {"file": {"type": "string"},
                                                "layout": {"type": "string", "enum": ["letterhead", "blank"]}}})
        async def render_docx(args: dict[str, Any]):
            ok, msg = await render.render_docx(self.job, args.get("file") or "content.json", args.get("layout"))
            if ok:
                self._preview("docx")
            return _text(msg, not ok)

        @tool("show_document", "Make a PDF or Word file you produced yourself (e.g. a Word file edited with "
              "python-docx) the current document: it is shown to him and becomes what he downloads/shares. "
              "For a Word document give the .docx itself (the app makes its preview); do not convert it first.",
              {"file": str})
        async def show_document(args: dict[str, Any]):
            src = self._local(args["file"])
            if not src.exists() or src.suffix.lower() not in DOC_EXT:
                return _text("Give an existing .pdf or .docx file.", True)
            job = self.job
            ext = src.suffix.lower()[1:]
            data = src.read_bytes()  # read first: src may itself be one of the files cleared below
            job.out.mkdir(exist_ok=True)
            for old in ("document.pdf", "document.docx", "preview.pdf"):
                (job.out / old).unlink(missing_ok=True)
            dst = job.out / f"document.{ext}"
            dst.write_bytes(data)
            note = ""
            if ext == "docx":
                ok, msg = await render.docx_to_pdf(dst, job.out / "preview.pdf")
                note = "" if ok else f" (no preview: {msg})"
            self._preview(ext)
            return _text(f"Shown to him as the current document{note}.")

        @tool("convert", "Convert an office file in the working folder with LibreOffice/Collabora: "
              "e.g. .doc/.odt → docx, docx → pdf. Returns the new file's path.",
              {"type": "object", "properties": {"file": {"type": "string"}, "to": {"type": "string", "enum": ["docx", "pdf", "odt"]}},
               "required": ["file", "to"]})
        async def convert(args: dict[str, Any]):
            src = self._local(args["file"])
            if not src.exists():
                return _text("No such file.", True)
            dst = src.with_suffix("." + args["to"])
            ok, msg = await render.convert(src, dst)
            return _text(str(dst.relative_to(self.job.work.resolve())) if ok else f"failed: {msg}", not ok)

        @tool("set_title", "Set the short human title of this document (shown in his document list).", {"title": str})
        async def set_title(args: dict[str, Any]):
            job = self.job
            job.title = args["title"].strip()[:120] or job.title
            job.save()
            self.emit({"type": "title", "title": job.title})
            return _text("ok")

        kinds = {t["id"]: t for t in jobs.templates() if not t.get("library")}

        @tool("use_template", "Switch this document to another kind (" + ", ".join(
            f"{k}: {t['name']} – {t['description']}" for k, t in kinds.items()) + "). Its files (GUIDE.md, "
              "layouts) are copied into the working folder; read GUIDE.md again afterwards. Ask him first.",
              {"template": str})
        async def use_template(args: dict[str, Any]):
            job, new = self.job, args["template"].strip()
            if new not in kinds:
                return _text(f"unknown kind; choose one of: {', '.join(kinds)}", True)
            if new != job.template:
                job.template = new
                if job.format not in kinds[new]["formats"]:
                    job.format = kinds[new]["formats"][0]
                await asyncio.to_thread(jobs.sync_template, job)
                job.save()
                self.emit({"type": "template", "template": new, "format": job.format})
            return _text(f"Now: {kinds[new]['name']}. Output: {job.format}. Read GUIDE.md now (it was replaced), "
                         "then carry on with everything he already told you.")

        # ---- Nextcloud --------------------------------------------------------
        def need_nc():
            return None if nextcloud.configured() else _text("Nextcloud is not set up on this server.", True)

        def brief(i: dict) -> str:
            when = time.strftime("%d %b %Y %H:%M", time.localtime(i["modified"])) if i.get("modified") else ""
            kind = "folder" if i["dir"] else f"{i['size'] // 1024} KB"
            return f"{'📁' if i['dir'] else '  '} {i['path']}   ({kind}, {when})"

        @tool("nc_list", "List a folder in his Nextcloud (path relative to his files root; '' = root).",
              {"type": "object", "properties": {"path": {"type": "string"}}})
        async def nc_list(args: dict[str, Any]):
            if e := need_nc():
                return e
            try:
                items = await nextcloud.listdir(args.get("path") or "")
            except FileNotFoundError:
                return _text("No such folder.", True)
            items = [i for i in items if not i["path"].startswith(config.NEXTCLOUD_SOURCES)]
            return _text("\n".join(brief(i) for i in items) or "(empty folder)")

        @tool("nc_search", "Find files or folders by name anywhere in his Nextcloud.", {"name": str})
        async def nc_search(args: dict[str, Any]):
            if e := need_nc():
                return e
            items = await nextcloud.search(args["name"])
            return _text("\n".join(brief(i) for i in items) or "Nothing found.")

        @tool("nc_download", "Copy a file from his Nextcloud into the working folder (nextcloud/<name>) so you "
              "can read or edit it. Remembers its version, so replacing it later can detect edits made meanwhile.",
              {"path": str})
        async def nc_download(args: dict[str, Any]):
            if e := need_nc():
                return e
            try:
                data, info = await nextcloud.download(args["path"])
            except FileNotFoundError:
                return _text("No such file.", True)
            job = self.job
            dest = job.work / "nextcloud" / info.get("name", Path(args["path"]).name)
            dest.parent.mkdir(exist_ok=True)
            dest.write_bytes(data)
            job.nc_seen[info.get("path") or args["path"]] = info.get("etag")
            job.save()
            return _text(f"Saved as {dest.relative_to(job.work)} ({len(data) // 1024} KB).")

        @tool(
            "nc_save",
            "Save one or more files from the working folder to his Nextcloud. Folders are created as needed. "
            "Saving the current document (out/document.pdf or .docx) also keeps its sources so it can be edited "
            "again later. mode: 'new' = only if nothing is there yet; 'replace' = overwrite (refused if the file "
            "was changed in Nextcloud since you last saw it, unless force=true); 'keep_both' = save as 'name (2)'.",
            {
                "type": "object",
                "properties": {
                    "files": {"type": "array", "minItems": 1, "items": {
                        "type": "object",
                        "properties": {"file": {"type": "string", "description": "local file in the working folder"},
                                       "path": {"type": "string", "description": "full Nextcloud path incl. file name"}},
                        "required": ["file", "path"]}},
                    "mode": {"type": "string", "enum": ["new", "replace", "keep_both"]},
                    "force": {"type": "boolean"},
                },
                "required": ["files", "mode"],
            },
        )
        async def nc_save(args: dict[str, Any]):
            if e := need_nc():
                return e
            mode, force = args["mode"], bool(args.get("force"))
            results, saved_doc = [], False
            for item in args["files"]:
                job = self.job
                src = self._local(item["file"])
                path = nextcloud.norm(item["path"])
                if not src.is_file():
                    results.append(f"✗ {item['file']}: no such file")
                    continue
                is_doc = src.parent == job.out.resolve() and src.name.startswith("document.")
                data = sources.stamped(job, src) if src.suffix.lower() in DOC_EXT else src.read_bytes()
                known = job.nc_seen.get(path) or next((s.get("etag") for s in reversed(job.saved) if s["path"] == path), None)
                try:
                    if mode == "new" and await nextcloud.stat(path):
                        results.append(f"✗ {path}: a file with this name already exists there (not saved). "
                                       "Ask him: replace it, keep both, or another name.")
                        continue
                    # replace: if we never saw this file's version there is nothing to compare; it overwrites
                    info = await nextcloud.upload(path, data, expect_etag=known if mode == "replace" else None,
                                                  force=force, keep_both=mode == "keep_both")
                except nextcloud.Conflict as c:
                    when = time.strftime("%d %b %H:%M", time.localtime(c.remote.get("modified") or time.time()))
                    results.append(f"✗ {path}: CHANGED IN NEXTCLOUD since you last saw it (edited {when}); not saved. "
                                   "Ask him what to do: bring those changes in (nc_download it and merge), "
                                   "replace anyway (force=true), or save yours as a copy (keep_both).")
                    continue
                except Exception as e:
                    log.warning("nc_save %s failed: %r", path, e)
                    results.append(f"✗ {path}: could not reach Nextcloud ({e.__class__.__name__})")
                    continue
                job = self.job
                rec = {"path": info.get("path", path), "fileid": info.get("fileid"), "etag": info.get("etag"),
                       "at": time.time(), "version": job.preview_version if is_doc else None}
                job.saved.append(rec)
                job.nc_seen[rec["path"]] = rec["etag"]
                if is_doc:
                    job.status = "exported"
                    saved_doc = True
                job.save()
                self.emit({"type": "saved", "path": rec["path"], "fileid": rec["fileid"], "doc": is_doc,
                           "save_state": job.save_state()})
                results.append(f"✓ saved {rec['path']}")
            if saved_doc:
                try:
                    await sources.push(self.job)
                except Exception as e:
                    log.warning("sources zip for %s failed: %r", self.job_id, e)
            return _text("\n".join(results), all(r.startswith("✗") for r in results))

        @tool("nc_move", "Move or rename a file/folder in his Nextcloud (only when he asked for it).",
              {"from": str, "to": str})
        async def nc_move(args: dict[str, Any]):
            if e := need_nc():
                return e
            try:
                info = await nextcloud.move(args["from"], args["to"])
            except Exception as e:
                return _text(f"failed: {e!r}", True)
            return _text(f"moved to {info.get('path')}")

        @tool("nc_delete", "Delete a file/folder in his Nextcloud (goes to his Nextcloud trash). Only when he "
              "clearly asked for it.", {"path": str})
        async def nc_delete(args: dict[str, Any]):
            if e := need_nc():
                return e
            await nextcloud.delete(args["path"])
            return _text("deleted (it is in his Nextcloud trash for a while)")

        return [ask_user, open_questions, close_questions, show_where, compile_pdf, render_docx, show_document, convert, set_title, use_template,
                nc_list, nc_search, nc_download, nc_save, nc_move, nc_delete]

    def _preview(self, fmt: str | None = None):
        job = self.job
        job.preview_version += 1
        if fmt:
            job.format = fmt
        job.save()
        self.emit({"type": "preview", "version": job.preview_version, "outputs": job.outputs(),
                   "format": job.format, "save_state": job.save_state()})

    # ---- lifecycle -------------------------------------------------------------
    async def _ensure_client(self):
        if self.client:
            return
        job = self.job
        tools = self._tools()
        bin_dir = str(Path(sys.executable).parent)  # python3 with python-docx, openpyxl, pypdf, pillow
        opts = ClaudeAgentOptions(
            model=config.MODEL,
            effort=config.EFFORT,
            permission_mode=config.PERMISSION_MODE,
            system_prompt=PROMPT + memory.context(),
            cwd=str(job.work),
            tools=BUILTIN,
            allowed_tools=[f"mcp__gcmv__{t.name}" for t in tools],
            mcp_servers={"gcmv": create_sdk_mcp_server("gcmv", tools=tools)},
            setting_sources=[],  # don't load ~/.claude settings / CLAUDE.md
            resume=job.session_id,
            cli_path=config.CLAUDE_CLI,
            env={
                "MCP_TOOL_TIMEOUT": str(7 * 24 * 3600 * 1000),  # a question card may wait for hours
                "PATH": bin_dir + os.pathsep + os.environ.get("PATH", ""),
                "NEXTCLOUD_APP_PASSWORD": "",  # Nextcloud goes through our tools
                "TZ": "Asia/Kolkata",
                "CLAUDE_CODE_AUTO_COMPACT_WINDOW": config.AUTO_COMPACT_WINDOW,  # safety net inside long turns
            },
            stderr=lambda line: log.debug("cli: %s", line),
            max_buffer_size=32 * 1024 * 1024,  # a tool result with a photo/page images is one big line (default 1 MB)
        )
        self.client = ClaudeSDKClient(opts)
        await self.client.connect()

    async def close(self):
        if self.answer and not self.answer.done():
            self.answer.cancel()
        if self.client:
            with contextlib.suppress(Exception):
                await self.client.disconnect()
        self.client = None

    def start_turn(self, text: str):
        """Run one user turn in the background; progress goes out as events."""
        self.task = asyncio.create_task(self._turn(text))

    async def _turn(self, text: str):
        compact = False
        async with self.turn_lock:
            self.busy, self.last_used = True, time.time()
            self.emit({"type": "busy", "busy": True})
            try:
                await self._ensure_client()
                await self.client.query(text)
                async for msg in self.client.receive_response():
                    self._handle(msg)
                compact = await self._context_size() > config.COMPACT_AT
            except (Exception, asyncio.CancelledError) as e:
                if self.shutting_down or _killed(e):
                    # Server stopping (signals hit the whole process group, so the CLI often dies
                    # before our shutdown hook runs). Nothing is lost: the session is saved and an
                    # open question stays answerable.
                    log.info("job %s paused (%r)", self.job_id, e)
                    await self.close()
                    if not self.job.open_cards:
                        self.emit({"type": "interrupted", "text": "Stopped before finishing. Send a message to continue."})
                    return
                log.exception("turn failed")
                self.emit({"type": "error", "text": "Something went wrong. Please try again in a moment."})
                await self.close()
            finally:
                self.busy, self.last_used = False, time.time()
                self.emit({"type": "busy", "busy": False})
                if self.inbox and not self.shutting_down:
                    self.start_turn(self._take_inbox())
                elif compact and not self.shutting_down and self.client:
                    await self._compact()

    async def _context_size(self) -> int:
        try:
            return int((await self.client.get_context_usage()).get("totalTokens") or 0)
        except Exception:
            log.exception("context usage")
            return 0

    async def _compact(self):
        """The agent is free and the context is big: summarise it (drops images and old turns).
        Runs under the turn lock, so anything he sends meanwhile waits and goes in right after."""
        self.compacting = True
        before = await self._context_size()
        try:
            await self.client.query(COMPACT)
            async for msg in self.client.receive_response():
                if isinstance(msg, ResultMessage) and msg.session_id:
                    job = self.job
                    job.session_id = msg.session_id
                    job.save()
            log.info("compacted job=%s (was %s tokens)", self.job_id, before)
        except (Exception, asyncio.CancelledError):
            log.exception("compact failed job=%s", self.job_id)
            await self.close()
        finally:
            self.compacting = False

    def _handle(self, msg):
        if isinstance(msg, SystemMessage) and msg.subtype == "init":
            sid = msg.data.get("session_id")
            if sid:
                job = self.job
                job.session_id = sid
                job.save()
        elif isinstance(msg, AssistantMessage):
            for b in msg.content:
                if isinstance(b, TextBlock) and b.text.strip():
                    self.emit({"type": "assistant", "text": b.text.strip()})
                elif isinstance(b, ToolUseBlock):
                    label = ACTIVITY.get(b.name)
                    target = json.dumps(b.input, ensure_ascii=False)
                    if b.name in ("Read", "Bash") and ("uploads/" in target or "original/" in target):
                        label = "Reading your file…"
                    if label:
                        self.emit({"type": "activity", "text": label})
        elif isinstance(msg, ResultMessage):
            job = self.job
            if msg.session_id:
                job.session_id = msg.session_id
            job.save()
            log.info("turn done job=%s turns=%s cost=%s", job.id, msg.num_turns, msg.total_cost_usd)

    # ---- his input: never blocked ------------------------------------------------
    # Three kinds of input — a message (typed text, photos, files), pen marks, answers to a card —
    # can each arrive at any time. None of them waits for or cancels another:
    #  - agent waiting on a card → the input is handed to it now (the card stays open if unanswered)
    #  - agent working           → kept, and handed over at its next question or when it finishes
    #  - agent idle              → starts a new turn
    def _take_inbox(self) -> str:
        text = "\n\n---\n\n".join(self.inbox)
        self.inbox = []
        return text

    def deliver(self, text: str):
        if self.answer and not self.answer.done():
            self.answer.set_result({"kind": "message", "text": text})
        elif self.busy:
            self.inbox.append(text)
        else:
            if self.compacting:  # the turn starts as soon as the tidy-up finishes
                self.emit({"type": "busy", "busy": True})
            self.start_turn(text)

    # ---- question cards: answered one question at a time ----------------------------------
    def answer_question(self, card_id: str, i: int, answer) -> bool:
        """One answer (or "Skip for now"). Returns False if that question is not open any more."""
        job = self.job
        card = next((c for c in job.open_cards if c["id"] == card_id), None)
        if card is None or i not in card_open(card):
            return False
        card.setdefault("answers", {})[str(i)] = answer
        job.save()
        self.emit({"type": "qanswered", "card": card_id, "q": i, "answer": answer})
        if not card_open(card):
            self._finish_card(job, card, from_him=True)
        elif answer != SKIPPED:  # act on it now: he must not have to finish the card first
            self._send_answer(job, card, i)
        return True

    def _send_answer(self, job: Job, card: dict, i: int):
        """Hand one answer to the agent while the rest of its card stays open."""
        if self.live_card == card["id"] and self.answer and not self.answer.done():
            self.answer.set_result({"kind": "partial"})  # ask_user reports what is answered so far
            return
        card["sent"] = sorted({*card.get("sent", []), i})
        job.save()
        rest = ", ".join(f"{card['id']}.{k + 1}" for k in card_open(card))
        self.deliver("He answered a question you asked earlier:\n"
                     + format_answers(card["questions"], card_answers(card), only=[i])
                     + f"\n\nStill open on his screen: {rest}. Do not ask them again.")

    def answer_card(self, card_id: str, answers: list, message: str = "") -> bool:
        """All answers of a card at once (the app before per-question answers)."""
        job = self.job
        card = next((c for c in job.open_cards if c["id"] == card_id), None)
        if card is None:
            return False
        for i in card_open(card):
            card.setdefault("answers", {})[str(i)] = answers[i] if i < len(answers) else SKIPPED
        job.save()
        self._finish_card(job, card, from_him=True, message=message)
        return True

    def close_questions(self, ids: list[str], why: str) -> tuple[list[str], list[str]]:
        """The agent closes questions it no longer needs answered. Returns (closed, not open)."""
        job = self.job
        if "all" in ids:
            ids = [f"{c['id']}.{i + 1}" for c in job.open_cards for i in card_open(c)]
        done, bad, finished = [], [], []
        for qid in ids:
            cid, _, n = str(qid).strip().partition(".")
            card = next((c for c in job.open_cards if c["id"] == cid), None)
            i = int(n) - 1 if n.isdigit() else -1
            if card is None or i not in card_open(card):
                bad.append(qid)
                continue
            card.setdefault("closed", {})[str(i)] = why
            done.append(qid)
            self.emit({"type": "qclosed", "card": cid, "q": i, "why": why})
            if not card_open(card) and card not in finished:
                finished.append(card)
        job.save()
        for card in finished:  # all of a card settled: he answered some, the agent closed the rest
            self._finish_card(job, card, from_him=bool(card.get("answers")))
        return done, bad

    def _finish_card(self, job: Job, card: dict, from_him: bool, message: str = ""):
        job.open_cards = [c for c in job.open_cards if c["id"] != card["id"]]
        job.save()
        answers = card_answers(card)
        self.emit({"type": "answered", "id": card["id"], "answers": answers, "message": message})
        if self.live_card == card["id"] and self.answer and not self.answer.done():
            self.answer.set_result({"kind": "answers", "answers": answers, "message": message})
        elif from_him:
            new = [i for i in range(len(answers)) if i not in card.get("sent", [])
                   and str(i) in card.get("answers", {})]
            if new or message:
                self.deliver("He answered questions you asked earlier (they had stayed open on his screen):\n\n"
                             + format_answers(card["questions"], answers, message, only=new))

    def open_list(self) -> str:
        """The questions still open on his screen and the answers so far on those cards (open_questions tool)."""
        out = []
        for c in self.job.open_cards:
            ans = card_answers(c)
            for i, q in enumerate(c["questions"]):
                state = ("open" if i in card_open(c) else
                         f"answered: {ans[i]}" if ans[i] is not None else "closed")
                out.append(f"- {c['id']}.{i + 1}: {q.get('question', '')} — {state}")
        return "\n".join(out)


class Sessions:
    def __init__(self):
        self.by_job: dict[str, AgentSession] = {}

    def get(self, job: Job) -> AgentSession:
        s = self.by_job.get(job.id)
        if not s:
            s = self.by_job[job.id] = AgentSession(job)
        return s

    async def reap_idle(self):
        while True:
            await asyncio.sleep(60)
            now = time.time()
            for jid, s in list(self.by_job.items()):
                if not s.busy and not s.subscribers and now - s.last_used > IDLE_SECONDS:
                    await s.close()
                    self.by_job.pop(jid, None)

    async def close_all(self):
        for s in self.by_job.values():
            s.shutting_down = True
        for s in self.by_job.values():
            await s.close()
            if s.task and not s.task.done():
                with contextlib.suppress(BaseException):
                    await asyncio.wait_for(s.task, 5)
