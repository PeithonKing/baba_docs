// Single-page app: #/ home · #/new/<tpl> format · #/new/<tpl>/<fmt> content · #/open · #/job/<id>
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// The agent's words may carry **bold**, *italic* and __underline__ to draw his eye. Only these three,
// built as elements (never as HTML).
const MARKS = /\*\*(?!\s)(.+?)(?<!\s)\*\*|(?<!\w)__(?!\s)(.+?)(?<!\s)__(?!\w)|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
function rich(tag, cls, text) {
  const e = el(tag, cls), s = String(text ?? "");
  let done = 0;
  for (const m of s.matchAll(MARKS)) {
    const [whole, b, u, i] = m;
    e.append(s.slice(done, m.index), rich(b ? "b" : u ? "u" : "i", null, b || u || i));
    done = m.index + whole.length;
  }
  e.append(s.slice(done));
  return e;
}
const icon = (name, cls) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) s.setAttribute("class", cls);
  const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
  u.setAttribute("href", `#i-${name}`); s.append(u); return s;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

// What he is holding. The pen is offered only on a tablet (touch screen, large).
const DEVICE = (() => {
  const touch = navigator.maxTouchPoints > 0;
  const short = Math.min(screen.width, screen.height);
  if (!touch) return "computer";
  return short >= 600 ? "tablet" : "phone";
})();
const PEN_OK = DEVICE === "tablet" || new URLSearchParams(location.search).has("pen");

let templates = [];
let job = null;           // current job object
let stream = null;        // EventSource
const LAYOUTS = new URLSearchParams(location.search).has("layouts");  // show the layout switch (see setLayout)
let lastSeq = 0;
let status = null;        // the single "working…" line
let busy = false;
let view = "new";         // document side: "new" | "original"
const attach = { content: { files: [], nc: [] }, chat: { files: [], nc: [] } };
let attachTarget = "content";

function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error((await r.text()) || r.status);
  return r.json();
}
const postJSON = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
function show(id, title) {
  for (const s of $$(".screen")) s.hidden = s.id !== id;
  $("#top").hidden = id === "home";
  $("#top").classList.toggle("wide", id === "job");
  $("#top-title").textContent = title || "";
  if (id !== "job") $("#doc-actions").hidden = true;
  $("#layout-seg").hidden = id !== "job" || !LAYOUTS;
  closeMenus();
}
function fmtDate(t) {
  return new Date(t * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}
function row({ ico, img, title, sub, right, onClick, cls }) {
  const li = el("li"), b = el("button", "row" + (cls ? " " + cls : ""));
  if (img) b.append(img);
  else if (ico) b.append(icon(ico, "ico"));
  const t = el("span", "t"); t.append(el("b", null, title));
  if (sub) t.append(el("span", null, sub));
  b.append(t);
  if (right !== null) b.append(right || icon("chev", "chev"));
  b.onclick = onClick; li.append(b); return li;
}

// ---------------- routing ----------------
window.addEventListener("hashchange", route);
$("#back").onclick = () => (history.length > 1 ? history.back() : (location.hash = "#/"));

async function route() {
  if (stream) { stream.close(); stream = null; }
  hidePicker();
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (!templates.length) templates = await api("/api/templates");
  if (parts[0] === "open") return showOpen();
  if (parts[0] === "new" && parts[1]) {
    const tpl = templates.find((t) => t.id === parts[1]);
    if (!tpl) return (location.hash = "#/");
    if (tpl.picker) return (location.hash = "#/open");
    if (!parts[2] && tpl.formats.length > 1) return show("format", tpl.name);
    return showContent(tpl, parts[2] || tpl.formats[0]);
  }
  if (parts[0] === "job" && parts[1]) return openJob(parts[1]);
  return showHome();
}

// ---------------- home ----------------
async function showHome() {
  show("home");
  const box = $("#templates"); box.innerHTML = "";
  for (const t of templates) {
    const b = el("button", "tile");
    b.append(icon(t.icon), el("b", null, t.name), el("span", null, t.description));
    b.onclick = () => (location.hash = t.picker ? "#/open" : `#/new/${t.id}`);
    box.append(b);
  }
  const list = await api("/api/jobs");
  $("#recent-h").hidden = !list.length;
  const ul = $("#recent"); ul.innerHTML = "";
  for (const j of list) ul.append(docCard(j));
}
// A recent document as a small sheet of paper: he knows a page by its look better than by its name.
function docCard(j) {
  const li = el("li"), b = el("button", "doc-card"), paper = el("span", "paper");
  if (j.outputs.preview) {
    const img = el("img"); img.alt = ""; img.loading = "lazy";
    img.src = `/api/jobs/${j.id}/thumb?v=${j.preview_version}`;
    img.onerror = () => img.remove();
    paper.append(img);
  }
  const st = j.save_state, note = el("span", "when", fmtDate(j.updated) + (j.format === "docx" ? " · Word" : ""));
  note.append(el("span", st === "saved" ? "state saved" : st === "changed" ? "state warn" : "state",
    st === "saved" ? "Saved" : st === "changed" ? "Not saved" : "Draft"));
  const cap = el("span", "cap"); cap.append(el("b", null, j.title), note);
  b.append(paper, cap);
  b.onclick = () => (location.hash = `#/job/${j.id}`);
  li.append(b); return li;
}

// ---------------- format ----------------
for (const b of $$("[data-format]"))
  b.onclick = () => (location.hash = location.hash.replace(/\/$/, "") + "/" + b.dataset.format);

// ---------------- attachments (camera, gallery, files, Nextcloud) ----------------
function pickSource(target, src) {
  attachTarget = target;
  closeMenus();
  if (src === "nextcloud") return openPicker({ mode: "attach" });
  $(`#in-${src}`).click();
}
for (const box of $$("[data-attach]"))
  for (const b of box.querySelectorAll("[data-src]"))
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); pickSource(box.dataset.attach, b.dataset.src); };
for (const id of ["camera", "gallery", "files"]) {
  const inp = $(`#in-${id}`);
  inp.onchange = () => { attach[attachTarget].files.push(...inp.files); inp.value = ""; renderAttach(attachTarget); };
}
function renderAttach(target) {
  const box = target === "content" ? $("#content-att") : $("#chat-att");
  const a = attach[target];
  box.innerHTML = "";
  a.files.forEach((f, i) => {
    const rm = () => { a.files.splice(i, 1); renderAttach(target); };
    if (f.type.startsWith("image/")) {
      const img = el("img"); img.src = URL.createObjectURL(f); img.alt = "Photo, tap to remove"; img.onclick = rm;
      box.append(img);
    } else box.append(fileChip(f.name, rm));
  });
  a.nc.forEach((f, i) => box.append(fileChip(f.name, () => { a.nc.splice(i, 1); renderAttach(target); }, true)));
}
function fileChip(name, onRemove, nc) {
  const c = el("button", "fchip");
  if (nc) { const i = el("img", "nc"); i.src = "/static/nextcloud.svg"; i.alt = ""; c.append(i); }
  else c.append(icon("file"));
  c.append(el("span", null, name), icon("x", "x"));
  c.type = "button"; c.title = "Tap to remove"; c.onclick = onRemove;
  return c;
}
function attachForm(fd, target) {
  for (const f of attach[target].files) fd.append("photos", f);
  for (const f of attach[target].nc) fd.append("nc_paths", f.path);
  attach[target] = { files: [], nc: [] }; renderAttach(target);
}

// ---------------- content ----------------
function showContent(tpl, fmt) {
  show("content", tpl.name);
  attach.content = { files: [], nc: [] }; renderAttach("content");
  $("#content-text").value = ""; $("#content-text").spoken = [];
  $("#start").onclick = async () => {
    stopMic();
    const text = $("#content-text").value.trim();
    $("#start").disabled = true; $("#start").textContent = "Starting…";
    const fd = new FormData();
    fd.append("template", tpl.id); fd.append("format", fmt); fd.append("text", text); fd.append("device", DEVICE);
    for (const p of $("#content-text").spoken || []) fd.append("spoken", p);
    attachForm(fd, "content");
    try {
      const j = await api("/api/jobs", { method: "POST", body: fd });
      location.replace(`#/job/${j.id}`);
    } catch { toast("Could not start. Please try again."); }
    finally { $("#start").disabled = false; $("#start").textContent = "Start"; }
  };
}

// ---------------- edit existing file ----------------
function showOpen() {
  show("open", "Edit existing file");
  $("#open-busy").hidden = true;
}
$("#open-nc").onclick = () => openPicker({ mode: "open" });
$("#open-device").onclick = () => $("#in-open").click();
$("#in-open").onchange = () => { const f = $("#in-open").files[0]; $("#in-open").value = ""; if (f) startOpen({ file: f }); };
async function startOpen({ file, path }) {
  await closePicker();
  $("#open-busy").hidden = false;
  const fd = new FormData(); fd.append("device", DEVICE);
  if (file) fd.append("file", file); else fd.append("nc_path", path);
  try {
    const r = await api("/api/open", { method: "POST", body: fd });
    if (r.reopened) toast("This document was made here. Opening it.", 4000);
    location.replace(`#/job/${r.id}`);
  } catch { $("#open-busy").hidden = true; toast("Could not open the file. Please try again."); }
}

// ---------------- Nextcloud picker ----------------
const picker = { mode: "attach", path: "", chosen: new Map(), q: "" };
const EXT_ICON = { pdf: "pdf", docx: "edit", doc: "edit", odt: "edit" };
// Each folder he opens is a step in the browser history, so the phone's Back goes up one folder;
// Back at the top closes the picker and leaves him where he was.
function openPicker({ mode }) {
  picker.mode = mode; picker.chosen = new Map(); picker.q = ""; picker.depth = 0;
  $("#picker-q").value = "";
  $("#picker-title").textContent = mode === "open" ? "Choose the file to edit" : "Add from Nextcloud";
  $("#picker").hidden = false; document.body.classList.add("noscroll");
  updatePickerFoot();
  loadFolder("");  // always start at the top of his Nextcloud
}
function hidePicker() { $("#picker").hidden = true; document.body.classList.remove("noscroll"); picker.depth = 0; }
function closePicker() {  // also removes its history steps; resolves once that is done
  if ($("#picker").hidden) return Promise.resolve();
  if (!picker.depth) { hidePicker(); return Promise.resolve(); }
  return new Promise((done) => { picker.closing = done; history.go(-picker.depth); });
}
window.addEventListener("popstate", (e) => {
  if ($("#picker").hidden) return;
  const st = e.state;
  if (picker.closing || !st || !("picker" in st)) {
    const done = picker.closing; picker.closing = null;
    hidePicker(); done?.();
    return;
  }
  picker.depth = st.depth;
  picker.q = ""; $("#picker-q").value = "";
  loadFolder(st.picker, false);
});
$("#picker-close").onclick = () => closePicker();
async function loadFolder(path, push = true) {
  if (push) { picker.depth++; history.pushState({ picker: path, depth: picker.depth }, ""); }
  picker.path = path;
  renderCrumbs(path);
  const ul = $("#picker-list"); ul.innerHTML = ""; ul.append(el("li", "loading", "Loading…"));
  try { const r = await api(`/api/nc/list?path=${encodeURIComponent(path)}`); renderItems(r.items, false); }
  catch { ul.innerHTML = ""; ul.append(el("li", "loading", "Could not reach Nextcloud.")); }
}
function renderCrumbs(path) {
  const nav = $("#crumbs"); nav.innerHTML = "";
  const parts = path ? path.split("/") : [];
  const home = el("button", null, "Home"); home.onclick = () => loadFolder(""); nav.append(home);
  parts.forEach((p, i) => {
    nav.append(el("span", "sep", "›"));
    const b = el("button", null, p); b.onclick = () => loadFolder(parts.slice(0, i + 1).join("/")); nav.append(b);
  });
  nav.hidden = !!picker.q;
}
function itemIcon(it) {
  if (it.dir) return icon("folder", "ico folder");
  const ext = it.name.split(".").pop().toLowerCase();
  if ((it.type || "").startsWith("image/") || ext === "pdf") {
    const img = el("img", "thumb"); img.loading = "lazy"; img.alt = "";
    img.src = `/api/nc/thumb/${it.fileid}`;
    img.onerror = () => img.replaceWith(icon(EXT_ICON[ext] || "file", "ico"));
    return img;
  }
  return icon(EXT_ICON[ext] || "file", "ico");
}
const OPENABLE = /\.(pdf|docx?|odt|rtf|jpe?g|png|webp|heic)$/i;
function renderItems(items, searching) {
  if (picker.mode === "open") items = items.filter((it) => it.dir || OPENABLE.test(it.name));
  const ul = $("#picker-list"); ul.innerHTML = "";
  if (!items.length) ul.append(el("li", "loading", searching ? "Nothing found." : "This folder is empty."));
  for (const it of items) {
    const when = it.modified ? fmtDate(it.modified) : "";
    const size = it.dir ? "" : it.size > 1048576 ? `${(it.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(it.size / 1024))} KB`;
    const where = searching ? it.path.split("/").slice(0, -1).join(" › ") || "Home" : "";
    const sub = [where, when, size].filter(Boolean).join(" · ");
    const check = el("span", "pick"); check.append(icon("check"));
    const li = row({
      img: itemIcon(it), title: it.name, sub,
      right: it.dir ? null : picker.mode === "attach" ? check : null,
      cls: picker.chosen.has(it.path) ? "chosen" : "",
      onClick: () => {
        if (it.dir) return (picker.q = "", $("#picker-q").value = "", loadFolder(it.path));
        if (picker.mode === "open") return startOpen({ path: it.path });
        if (picker.chosen.has(it.path)) picker.chosen.delete(it.path); else picker.chosen.set(it.path, it);
        li.firstChild.classList.toggle("chosen", picker.chosen.has(it.path));
        updatePickerFoot();
      },
    });
    if (it.dir) li.firstChild.append(icon("chev", "chev"));
    ul.append(li);
  }
}
function updatePickerFoot() {
  const n = picker.chosen.size;
  $("#picker-foot").hidden = picker.mode !== "attach" || !n;
  $("#picker-ok").textContent = n === 1 ? "Add this file" : `Add ${n} files`;
}
$("#picker-ok").onclick = () => {
  attach[attachTarget].nc.push(...[...picker.chosen.values()].map((i) => ({ path: i.path, name: i.name })));
  renderAttach(attachTarget); closePicker();
};
let searchT;
$("#picker-q").oninput = () => {
  clearTimeout(searchT);
  searchT = setTimeout(async () => {
    picker.q = $("#picker-q").value.trim();
    if (picker.q.length < 2) { picker.q = ""; return loadFolder(picker.path, false); }
    renderCrumbs(picker.path);
    try { renderItems((await api(`/api/nc/search?q=${encodeURIComponent(picker.q)}`)).items, true); } catch { }
  }, 350);
};

// ---------------- job ----------------
async function openJob(id) {
  const run = (openJob.run = (openJob.run || 0) + 1); // a newer call wins if two overlap
  show("job", "");
  setTab("chat");
  $("#messages").innerHTML = ""; $("#pages").innerHTML = ""; $("#pages-orig").innerHTML = "";
  $("#doc-actions").hidden = true; $("#doc-dot").hidden = true; $("#doc-bar").hidden = true;
  stopMarking(); pageInfo.new = []; pageInfo.original = [];
  setZoom(1);
  status = null; lastSeq = 0; hasPreview = false;
  cardsById.clear(); recorded.clear(); openQs = []; renderDock();
  let j;
  try { j = await api(`/api/jobs/${id}`); } catch { return (location.hash = "#/"); }
  if (run !== openJob.run) return;
  job = j;
  $("#top-title").textContent = job.title;
  for (const ev of job.events) handleEvent(ev, true);
  setBusy(job.busy);
  if (job.busy && !job.waiting) setStatus("Working…");
  if (job.original) await loadOriginal();
  if (job.outputs.preview) await loadPreview(job.outputs, true);
  if (run !== openJob.run) return;
  setView(job.outputs.preview || !job.original ? "new" : "original");
  renderSave();
  dockFromCards(job.open_cards);  // every open question, also after a reload or server restart
  connect();
}

// Live updates. The browser reconnects by itself after a dropped connection (and resumes from the
// last event it got). What it cannot notice is a connection that silently died, e.g. while he was in
// the camera app or the tablet slept: so the stream is reopened whenever the app comes back to the
// screen or the network returns, and when nothing (not even the server's ping) has arrived for 45 s.
let heardAt = 0;
function connect() {
  stream?.close();
  heardAt = Date.now();
  stream = new EventSource(`/api/jobs/${job.id}/stream?after=${lastSeq}`);
  stream.onmessage = (m) => { heardAt = Date.now(); handleEvent(JSON.parse(m.data), false); };
  stream.addEventListener("ping", () => { heardAt = Date.now(); });
  stream.onerror = () => {  // CLOSED = the browser gave up (e.g. server restarting): try again shortly
    if (stream.readyState === EventSource.CLOSED) setTimeout(() => { if (job && stream?.readyState === EventSource.CLOSED) connect(); }, 3000);
  };
}
function reconnectIfOpen() { if (job && stream && document.visibilityState === "visible") connect(); }
document.addEventListener("visibilitychange", reconnectIfOpen);
addEventListener("online", reconnectIfOpen);
setInterval(() => { if (job && stream && document.visibilityState === "visible" && Date.now() - heardAt > 45000) connect(); }, 15000);

// The chat follows the newest message. If he scrolls up to read, it stays there and a ↓ button
// brings him back; content that grows later (photos loading, a card's next step) keeps it at the bottom.
let stickChat = true;
function scrollChat() { const m = $("#messages"); m.scrollTop = m.scrollHeight; stickChat = true; $("#to-bottom").hidden = true; }
{
  const m = $("#messages");
  const away = () => m.scrollHeight - m.scrollTop - m.clientHeight;
  m.addEventListener("scroll", () => { stickChat = away() < 60; $("#to-bottom").hidden = away() < 200; }, { passive: true });
  const follow = () => { if (stickChat) m.scrollTop = m.scrollHeight; };
  new MutationObserver(follow).observe(m, { childList: true, subtree: true });
  m.addEventListener("load", follow, true);  // images in the chat finish loading
  new ResizeObserver(follow).observe(m);
  $("#to-bottom").onclick = () => { m.scrollTo({ top: m.scrollHeight, behavior: REDUCED ? "auto" : "smooth" }); stickChat = true; };
}

function setStatus(text) {
  if (!text) { status?.remove(); status = null; return; }
  if (!status) { status = el("div", "status"); status.append(el("span", "spin"), el("span")); }
  status.lastChild.textContent = text;
  $("#messages").append(status); // keep it last
}

function userBubble(ev) {
  const m = el("div", "msg me", ev.text || "");
  for (const p of ev.photos || []) {
    const img = el("img"); img.src = `/api/jobs/${job.id}/upload/${p.split("/").pop()}`; img.alt = "Photo";
    img.onerror = () => img.remove(); m.append(img);
  }
  for (const f of ev.files || []) { const c = el("span", "fchip static"); c.append(icon("file"), el("span", null, f)); m.append(c); }
  return m;
}

function handleEvent(ev, replay) {
  if (ev.seq) { if (ev.seq <= lastSeq) return; lastSeq = ev.seq; }
  const box = $("#messages");
  const add = (node) => { status ? box.insertBefore(node, status) : box.append(node); };
  switch (ev.type) {
    case "user": {
      if (ev.answer) break;  // old single-question answers (the record below shows them)
      if (ev.opened) { add(el("div", "msg note", `Opened ${(ev.files || [])[0] || "the file"}`)); break; }
      if (!ev.text && !(ev.photos || []).length && !(ev.files || []).length) break;
      add(userBubble(ev)); break;
    }
    case "assistant": add(rich("div", "msg bot", ev.text)); break;
    case "activity":
      if (!replay) { setStatus(ev.text); if (/PDF|Word|document/.test(ev.text)) setUpdating(true); }
      break;
    case "question":  // replay: the open ones come from job.open_cards (with what is answered so far)
      if (!ev.questions) break;  // very old single-question form
      cardsById.set(ev.id, ev);
      if (!replay) { setStatus(null); dockAdd(ev); }
      break;
    case "qanswered": dockRemove(ev.card, ev.q); logQuestion(ev.card, ev.q, ev.answer); break;
    case "qclosed": dockRemove(ev.card, ev.q); logQuestion(ev.card, ev.q, `(closed: ${ev.why})`); break;
    case "answered":  // whole card done; also the only record in chats from before per-question answers
      dockRemove(ev.id);
      (ev.answers || []).forEach((a, i) => logQuestion(ev.id, i, a));
      renderDrafting(); break;
    case "error": setStatus(null); add(el("div", "msg err", ev.text)); break;
    case "interrupted": setStatus(null); add(el("div", "msg note", ev.text)); break;
    case "title": job.title = ev.title; $("#top-title").textContent = ev.title; break;
    case "template": job.template = ev.template; job.format = ev.format; break;
    case "where": if (!replay) showWhere(ev.target); break;
    case "preview":
      if (!replay && "save_state" in ev) job.save_state = ev.save_state; // replay: the job's own state is newer
      if (ev.format) job.format = ev.format;
      if (!replay) {
        loadPreview(ev.outputs);
        setView("new");
        if (!$("#job").classList.contains("show-doc")) $("#doc-dot").hidden = false;
      }
      renderSave();
      break;
    case "saved":
      if (ev.doc && !replay) { job.save_state = ev.save_state; job.last_saved = { path: ev.path, fileid: ev.fileid }; }
      if (!replay) { renderSave(true); if (ev.doc) attention($("#sync"), "done"); }
      break;
    case "busy":
      if (!replay) {
        setBusy(ev.busy); setStatus(ev.busy ? (status ? status.lastChild.textContent : "Working…") : null);
        if (!ev.busy) setUpdating(false);
        renderDrafting();
      }
      break;
  }
  scrollChat();
  renderPill();
}

// ---------------- questions ----------------
// Every open question, from all the cards the agent asked, waits together in ONE stack at the bottom
// of the chat (the "dock"), shown one at a time. Each answer (or "Skip for now") goes to the server
// right away, so nothing is lost on a reload. In the chat, each one he answered or skipped, or the
// agent closed, goes into a quiet folded line (logQuestion).
const OTHER = "Other (write below)";
const SKIP = "(skipped for now)";
const cardsById = new Map();   // card id → card (from question events), for the records in the chat
let openQs = [];               // [{ card, i, q, intro }] in the order he sees them
let dockCur = { key: null };   // what he has tapped / typed on the question on screen

function cardEntries(card) {
  const a = card.answers || {}, c = card.closed || {};
  return card.questions.map((q, i) => ({ card: card.id, i, q, intro: i === 0 ? card.intro : "" }))
    .filter((e) => !(String(e.i) in a) && !(String(e.i) in c));
}
function dockFromCards(cards) {
  openQs = [];
  // newest card first, so old unanswered ones never bury what was just asked
  for (const c of [...(cards || [])].reverse()) { cardsById.set(c.id, c); openQs.push(...cardEntries(c)); }
  renderDock();
}
function dockAdd(card) {  // a new card: its questions come right after the one on screen
  const add = cardEntries(card);
  openQs = openQs.length ? [openQs[0], ...add, ...openQs.slice(1)] : add;
  renderDock(true);
}
function dockRemove(cardId, i) {  // i undefined = every question of that card
  const before = openQs.length;
  openQs = openQs.filter((e) => !(e.card === cardId && (i === undefined || e.i === i)));
  if (openQs.length !== before) renderDock();
}
const dockHasInput = () => !!dockCur.key &&
  (Array.isArray(dockCur.value) ? dockCur.value.length > 0 : dockCur.value != null || !!dockCur.other.trim());

function renderDock(fresh) {
  const dock = $("#dock");
  clearTimeout(dock.nudge);
  if (!openQs.length) {
    dock.hidden = true; dock.replaceChildren(); dockCur = { key: null };
    clearPointer(); renderPill(); renderDrafting(); return;
  }
  const cur = openQs[0], q = cur.q, key = `${cur.card}.${cur.i}`;
  if (dockCur.key !== key) dockCur = { key, value: q.multiple ? [] : null, other: "", raw: "", sending: false };
  const isPick = q.type === "date" || q.type === "time";
  const opts = isPick ? [] : [...(q.options || [])];
  if (!isPick && q.other && opts.length) opts.push(OTHER);

  const wrap = el("div", "q");
  if (fresh && !REDUCED) wrap.classList.add("enter");
  wrap.append(el("div", "q-count", openQs.length > 1 ? `Question 1 of ${openQs.length}` : "A question for you"));
  if (cur.intro) wrap.append(rich("p", "intro", cur.intro));
  const body = el("div", "q-body"); wrap.append(body);
  body.append(rich("b", "q-text", q.question));
  if (q.why) body.append(rich("p", "why", q.why));
  if (q.multiple && opts.length) body.append(el("p", "q-multi", "You can choose more than one, then tap Next."));

  const chips = el("div", "chips");
  const otherBox = el("div", "other");
  const ta = el("textarea"); ta.rows = 2; ta.placeholder = opts.length ? "Write your answer" : "Your answer";
  ta.value = dockCur.other;
  otherBox.append(ta);
  const nextBtn = el("button", "btn primary small", "Next"); nextBtn.type = "button";
  const skip = el("button", "link skip", "Skip for now"); skip.type = "button";

  const otherOn = () => !isPick && (!opts.length || (q.multiple ? dockCur.value.includes(OTHER) : dockCur.value === OTHER));
  const answer = () => {  // what goes to the server, or null while nothing is chosen yet
    if (isPick) return dockCur.value;
    const v = dockCur.value, other = dockCur.other.trim();
    const parts = Array.isArray(v) ? v.filter((x) => x !== OTHER) : v && v !== OTHER ? [v] : [];
    if (otherOn() && other) parts.push(other);
    if (!parts.length) return null;
    return q.multiple ? parts : parts.join(", ");
  };
  // single choices go on tap; Next is for several choices, typed answers and dates / times
  const sync = () => {
    nextBtn.disabled = answer() == null;
    nextBtn.hidden = !(q.multiple || otherOn() || isPick);
    otherBox.hidden = !otherOn();
  };
  ta.oninput = () => { dockCur.other = ta.value; sync(); };

  if (isPick) renderPick(body, q, chips, sync, submit);
  else {
    opts.forEach((o, k) => {
      const c = el("button", q.multiple ? "chip multi" : "chip", o); c.type = "button";
      if (fresh && !REDUCED) c.style.animationDelay = `${k * 60}ms`;
      if (q.multiple ? dockCur.value.includes(o) : dockCur.value === o) c.classList.add("on");
      c.onclick = async () => {
        if (dockCur.sending) return;
        if (q.multiple) {
          const a = dockCur.value, at = a.indexOf(o);
          at >= 0 ? a.splice(at, 1) : a.push(o);
          c.classList.toggle("on", at < 0); sync();
          if (o === OTHER && at < 0) ta.focus();
          return;
        }
        dockCur.value = o;
        for (const x of chips.children) x.classList.toggle("on", x === c);
        sync();
        if (o === OTHER) return ta.focus();
        c.classList.add("tick");  // short ✓ so he sees the tap registered
        await sleep(REDUCED ? 120 : 380);
        submit(o);
      };
      chips.append(c);
    });
    if (opts.length) body.append(chips);
    body.append(otherBox);
  }
  skip.onclick = () => submit(SKIP);
  nextBtn.onclick = () => { const a = answer(); if (a != null) submit(a); };
  const nav = el("div", "q-nav");
  nav.append(skip, el("span", "grow"), nextBtn);
  body.append(nav);
  sync();

  dock.replaceChildren(wrap); dock.hidden = false;
  clearPointer();
  if (q.point_at) pointAt(q.point_at, q.on || "new");
  dock.nudge = setTimeout(() => { wrap.classList.remove("nudge"); void wrap.offsetWidth; wrap.classList.add("nudge"); }, 30000);
  renderPill(); renderDrafting();

  async function submit(value) {
    if (dockCur.sending) return;
    dockCur.sending = true; wrap.classList.add("sending");
    try {
      const r = await fetch(`/api/jobs/${job.id}/answer`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: cur.card, q: cur.i, answer: value }) });
      if (!r.ok && r.status !== 409) throw new Error(r.status);  // 409: it was answered already
      dockCur = { key: null };
      dockRemove(cur.card, cur.i);
    } catch {
      dockCur.sending = false; wrap.classList.remove("sending");
      toast("Could not send. Please try again.");
    }
  }
}

// A calendar / clock question: he picks, never types. The answer carries the weekday, so the
// document's "Thursday, 19 November" is always right.
const fmtDay = (v) => { const [y, m, d] = v.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" }); };
const fmtClock = (v) => { const [h, m] = v.split(":").map(Number);
  return `${(h % 12) || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
function renderPick(body, q, chips, sync, submit) {
  const isDate = q.type === "date";
  const show = el("p", "picked", "");
  const input = el("input", "picker-in"); input.type = isDate ? "date" : "time";
  input.value = dockCur.raw || "";
  const update = () => {
    const v = input.value; dockCur.raw = v;
    if (v) dockCur.value = isDate ? fmtDay(v) : fmtClock(v);
    show.textContent = dockCur.value || (isDate ? "Tap to choose a date" : "Tap to choose a time");
    show.classList.toggle("empty", !dockCur.value);
    for (const c of chips.children) c.classList.toggle("on", c.textContent === dockCur.value);
    sync();
  };
  (q.options || []).forEach((o) => {
    const c = el("button", "chip", o); c.type = "button";
    c.onclick = async () => {
      if (dockCur.sending) return;
      input.value = ""; dockCur.raw = ""; dockCur.value = o; update();
      c.classList.add("tick"); await sleep(REDUCED ? 120 : 380); submit(o);
    };
    chips.append(c);
  });
  const box = el("label", "pick-box");
  box.append(icon(isDate ? "cal" : "clock"), show, input);
  input.oninput = input.onchange = update;
  box.onclick = () => { try { input.showPicker(); } catch { input.focus(); } };
  if (chips.children.length) body.append(chips);
  body.append(box);
  update();
}

// What became of the questions: a folded line in the chat ("✓ Yes, same files", or "2 answered ·
// 5 not needed"); a tap opens it. Questions that follow each other share one line.
const recorded = new Set();  // "card.i" already in the chat (a card's last event repeats its answers)
function logQuestion(cardId, i, answer) {
  const q = cardsById.get(cardId)?.questions[i], key = `${cardId}.${i}`;
  if (!q || recorded.has(key) || answer == null || answer === "") return;
  recorded.add(key);
  if (Array.isArray(answer)) answer = answer.join(", ");
  const kind = answer === SKIP ? "skipped" : String(answer).startsWith("(closed:") ? "closed" : "answered";

  const box = $("#messages"), last = status ? status.previousElementSibling : box.lastElementChild;
  let log = last?.classList.contains("qlog") ? last : null;
  if (!log) {
    log = el("details", "qlog");
    const head = el("summary"); head.append(el("span"));
    log.append(head, el("dl"));
    log.ontoggle = () => { if (log.open) log.scrollIntoView({ block: "nearest" }); };
    box.insertBefore(log, status);
  }
  const row = el("div", kind);
  row.append(rich("dt", null, q.question));
  if (kind !== "closed") row.append(el("dd", null, kind === "skipped" ? "Skipped" : answer));
  log.lastChild.append(row);

  const n = (k) => log.lastChild.querySelectorAll(`.${k}`).length;
  const done = n("answered"), skipped = n("skipped"), closed = n("closed");
  log.firstChild.firstChild.textContent = done === 1 && !skipped && !closed
    ? `✓ ${log.querySelector(".answered dd").textContent}`
    : [done && `✓ ${done} answered`, skipped && `${skipped} skipped`,
       closed && `${closed} ${closed === 1 ? "question" : "questions"} not needed`].filter(Boolean).join(" · ");
}

// ---------------- composer ----------------
$("#chat-text").addEventListener("input", (e) => { e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + "px"; });
// ---------------- voice typing (the browser's own speech recognition, English) ----------------
// Chrome / Samsung Internet only, and only on https (or localhost); otherwise the mic buttons stay hidden.
// One tap starts listening; the words appear in the box as he talks, and it keeps listening through
// pauses until he taps again (or sends, or stays quiet for 30 s). Nothing is sent by itself.
// The box remembers which words were spoken (ta.spoken): they go along with the message so the agent
// knows which words may be misheard. A spoken bit he corrects by hand no longer matches, so counts as typed.
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
let mic = null;  // { rec, btn, ta, on } while listening
const QUIET_MS = 30000;
function setupMic(btn, ta, placeholder) {
  ta.spoken = [];
  if (!Speech || !isSecureContext) return;
  btn.hidden = false;
  if (placeholder) ta.placeholder = placeholder;
  btn.onclick = () => (mic && mic.btn === btn ? stopMic() : startMic(btn, ta));
}
function stopMic() { if (mic) { mic.on = false; clearTimeout(mic.quiet); mic.rec.stop(); } }
function spokenOf(ta, fd) { for (const p of ta.spoken || []) fd.append("spoken", p); ta.spoken = []; }
function startMic(btn, ta) {
  stopMic();
  const m = { btn, ta, on: true };
  mic = m;
  const quietLater = () => { clearTimeout(m.quiet); m.quiet = setTimeout(stopMic, QUIET_MS); };
  // Android ends a session by itself after a pause even when continuous: start a new one while he
  // still has it on. Each session adds its words after what is in the box at that moment.
  const session = () => {
    const rec = new Speech();
    rec.lang = "en-IN"; rec.interimResults = true; rec.continuous = true; rec.maxAlternatives = 1;
    const before = ta.value && !/\s$/.test(ta.value) ? ta.value + " " : ta.value;
    let said = "";
    rec.onresult = (e) => {
      said = [...e.results].map((r) => r[0].transcript).join(" ").replace(/\s+/g, " ").trim();
      ta.value = before + said;
      ta.dispatchEvent(new Event("input"));  // grow the chat box
      quietLater();
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;  // a pause: keep going (or stopped)
      m.on = false;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("Please allow the microphone for this app, then tap the mic again.");
      else if (e.error === "network") toast("Voice typing needs the internet. Please type instead.");
      else toast("Voice typing didn't work. Please try again or type.");
    };
    rec.onend = () => {
      if (said) ta.spoken.push(said);
      if (m.on && mic === m) { try { return session(); } catch { } }
      clearTimeout(m.quiet);
      btn.classList.remove("listening"); btn.querySelector("span")?.replaceChildren("Speak");
      if (mic === m) mic = null;
    };
    m.rec = rec;
    rec.start();
  };
  try { session(); } catch { mic = null; return toast("Voice typing didn't work. Please try again or type."); }
  quietLater();
  btn.classList.add("listening"); btn.querySelector("span")?.replaceChildren("Listening… tap to stop");
}
setupMic($("#chat-mic"), $("#chat-text"));
setupMic($("#content-mic"), $("#content-text"), "Type or paste here, or tap Speak and talk.");

$("#composer").onsubmit = async (e) => {
  e.preventDefault();
  stopMic();  // nothing more gets added after he sends
  const ta = $("#chat-text");
  const text = ta.value.trim();
  const a = attach.chat;
  if (!text && !a.files.length && !a.nc.length) return;
  // Always sent, whatever else is going on (open cards stay open; the agent gets it right away
  // or as soon as it finishes what it is doing).
  const fd = new FormData(); fd.append("text", text);
  const keep = { text, files: [...a.files], nc: [...a.nc], spoken: [...ta.spoken] };
  spokenOf(ta, fd);
  attachForm(fd, "chat");
  ta.value = ""; ta.style.height = "";
  if (!(await sendMessage(fd))) {  // put it back so nothing he wrote is lost
    ta.value = keep.text; ta.spoken = keep.spoken; attach.chat = { files: keep.files, nc: keep.nc }; renderAttach("chat");
  }
};
async function sendMessage(fd) {
  const btn = $("#send"); btn.disabled = true;  // only against a double tap
  try { await api(`/api/jobs/${job.id}/message`, { method: "POST", body: fd }); return true; }
  catch { toast("Could not send. Please try again."); return false; }
  finally { btn.disabled = false; }
}
async function sendText(text) {
  const fd = new FormData(); fd.append("text", text);
  return sendMessage(fd);
}
function setBusy(b) { busy = b; }

// tabs (phone)
function setTab(t) {
  $("#job").classList.toggle("show-doc", t === "doc");
  for (const b of $$("[data-tab]")) b.classList.toggle("on", b.dataset.tab === t);
  if (t === "doc") { $("#doc-dot").hidden = true; sharpenSoon(); }
  renderPill();
}
for (const b of $$("[data-tab]")) b.onclick = () => setTab(b.dataset.tab);

// layouts on a tablet / computer, like Overleaf: chat only · side by side · document only.
// He never used the switch, so it is hidden and the app is always side by side; ?layouts shows it
// again (for trying it out), and only then is the choice remembered.
const WIDE = matchMedia("(min-width: 740px)");
let layout = LAYOUTS ? (() => { try { return localStorage.getItem("layout") || "split"; } catch { return "split"; } })() : "split";
function setLayout(l) {
  layout = l;
  const j = $("#job");
  j.classList.remove("layout-chat", "layout-split", "layout-doc");
  j.classList.add(`layout-${l}`);
  for (const b of $$("[data-layout]")) b.classList.toggle("on", b.dataset.layout === l);
  if (LAYOUTS) try { localStorage.setItem("layout", l); } catch { }
  if (l !== "doc" && WIDE.matches) scrollChat();
  sharpenSoon();
  renderPill();
}
for (const b of $$("[data-layout]")) b.onclick = () => setLayout(b.dataset.layout);
WIDE.addEventListener("change", () => { sharpenSoon(); renderPill(); });
setLayout(layout);

// Only the document is on screen: never let a waiting question (or work in progress) go unnoticed.
function docOnly() {
  if (marking) return false;
  return WIDE.matches ? layout === "doc" : $("#job").classList.contains("show-doc");
}
function renderPill() {
  const pill = $("#waiting");
  if (!job || $("#job").hidden) { pill.hidden = true; return; }
  const card = openQs.length > 0;
  pill.hidden = !docOnly() || !(card || busy);
  if (pill.hidden) return;
  pill.className = card ? "waiting ask" : "waiting work";
  pill.replaceChildren(...(card ? [icon("chat"), el("span", null, "A question is waiting — tap to answer")]
    : [el("span", "spin"), el("span", null, "Working on it…")]));
}
$("#waiting").onclick = () => {
  if (WIDE.matches) setLayout("split"); else setTab("chat");
  const card = !$("#dock").hidden && $("#dock");
  if (card) setTimeout(() => card.scrollIntoView({ behavior: REDUCED ? "auto" : "smooth", block: "center" }), 60);
};

// ---------------- document side ----------------
let hasPreview = false;
const pageInfo = { new: [], original: [] };   // per page: { box, canvas, page (pdf.js), vp1 }

function setView(v) {
  if (v === "original" && !job.original) v = "new";
  view = v;
  $("#pages").hidden = v !== "new";
  $("#pages-orig").hidden = v !== "original";
  for (const b of $$("#view-seg button")) b.classList.toggle("on", b.dataset.view === v);
  $("#view-seg").hidden = !job.original;
  const shown = v === "new" ? hasPreview : pageInfo.original.length > 0;
  $("#pen").hidden = !PEN_OK || !shown || !!marking;
  $("#zoom").hidden = !shown;
  $("#doc-bar").hidden = $("#view-seg").hidden && $("#pen").hidden && $("#pen-bar").hidden && $("#zoom").hidden;
  renderDrafting();
  penHintOnce();
}
for (const b of $$("#view-seg button")) b.onclick = () => { stopMarking(); setView(b.dataset.view); sharpenSoon(); };

function renderDrafting() {
  const showing = view === "new" ? hasPreview : true;
  $("#drafting").hidden = showing || !busy || openQs.length > 0;
  $("#doc-empty").hidden = showing || busy;
}
function setUpdating(on) { $("#updating").hidden = !(on && hasPreview && view === "new"); }

async function renderPdf(url, container, key) {
  const pdf = await pdfjsLib.getDocument(url).promise;
  const frag = document.createDocumentFragment();
  const info = [];
  const width = Math.min($("#desk").clientWidth - 32 || window.innerWidth, 820);
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: (width / vp1.width) * Math.min(window.devicePixelRatio || 1, 2.5) });
    const c = document.createElement("canvas"); c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    const box = el("div", "page"); box.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
    box.append(c, el("div", "marks"));
    frag.append(box);
    info.push({ box, canvas: c, page, vp1 });
  }
  container.innerHTML = ""; container.append(frag);
  pageInfo[key] = info;
  if (zoom > 1) sharpenSoon();
}

// ---------------- zoom (pinch with two fingers, + / − buttons, ctrl + wheel) ----------------
let zoom = 1;
const ZMAX = 4;
function setZoom(z) {
  zoom = z;
  $("#desk").style.setProperty("--zoom", z);
  $("#zoom-level").textContent = `${Math.round(z * 100)}%`;
}
function zoomAt(z, cx, cy) {
  z = Math.min(ZMAX, Math.max(1, z));
  if (Math.abs(z - zoom) < 0.001) return;
  const desk = $("#desk"), r = desk.getBoundingClientRect();
  const fx = (cx ?? r.left + r.width / 2) - r.left, fy = (cy ?? r.top + r.height / 3) - r.top;
  const k = z / zoom, sx = desk.scrollLeft + fx, sy = desk.scrollTop + fy;
  setZoom(z);
  desk.scrollLeft = sx * k - fx; desk.scrollTop = sy * k - fy;  // keep the point under the fingers still
  sharpenSoon();
}
$("#zoom-in").onclick = () => zoomAt(zoom * 1.25);
$("#zoom-out").onclick = () => zoomAt(zoom / 1.25);
$("#zoom-level").onclick = () => zoomAt(1);
(() => {
  const desk = $("#desk");
  const fingers = (list) => [...list].filter((t) => t.touchType !== "stylus"); // the pen draws, it never zooms
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  // Reading: one finger scrolls natively; two fingers pinch (touch events).
  let pinch = null;
  desk.addEventListener("touchstart", (e) => {
    if (marking) return;
    const t = fingers(e.touches);
    if (t.length === 2) pinch = { d: dist(t), z: zoom };
  }, { passive: true });
  desk.addEventListener("touchmove", (e) => {
    if (marking) { e.preventDefault(); return; }  // marking: moving is done by the pointer code below
    const t = fingers(e.touches);
    if (pinch && t.length === 2) {
      e.preventDefault();
      zoomAt(pinch.z * dist(t) / pinch.d, (t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2);
    }
  }, { passive: false });
  const end = (e) => { if (fingers(e.touches).length < 2) pinch = null; };
  desk.addEventListener("touchend", end); desk.addEventListener("touchcancel", end);
  // Marking: pointer events say exactly what touched the screen. Only fingers (pointerType
  // "touch") move or zoom the page; the pen never does — it only writes (see startMarking).
  const pts = new Map();
  let mpinch = null;
  const two = () => [...pts.values()].slice(0, 2);
  desk.addEventListener("pointerdown", (e) => {
    if (!marking || e.pointerType !== "touch") return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { const [a, b] = two(); mpinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom }; }
  });
  desk.addEventListener("pointermove", (e) => {
    if (!marking || e.pointerType !== "touch" || !pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size >= 2 && mpinch) {
      const [a, b] = two();
      zoomAt(mpinch.z * Math.hypot(a.x - b.x, a.y - b.y) / mpinch.d, (a.x + b.x) / 2, (a.y + b.y) / 2);
    } else if (pts.size === 1) desk.scrollBy(prev.x - e.clientX, prev.y - e.clientY);
  });
  const lift = (e) => { pts.delete(e.pointerId); if (pts.size < 2) mpinch = null; };
  desk.addEventListener("pointerup", lift); desk.addEventListener("pointercancel", lift);
  desk.addEventListener("wheel", (e) => {  // laptop trackpad pinch arrives as ctrl + wheel
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomAt(zoom * Math.exp(-e.deltaY / 300), e.clientX, e.clientY);
  }, { passive: false });
})();

// Pages are drawn for the size they are shown at; after zooming or a layout change, redraw the
// visible ones more sharply (capped, so a long document does not eat the tablet's memory).
function sharpenSoon() { clearTimeout(sharpenSoon.t); sharpenSoon.t = setTimeout(sharpen, 280); }
async function sharpen() {
  const run = (sharpen.run = (sharpen.run || 0) + 1);
  const dpr = Math.min(devicePixelRatio || 1, 2.5);
  for (const p of pageInfo[view] || []) {
    if (!p.page) continue;
    const w = p.box.getBoundingClientRect().width;
    if (!w) continue;
    const want = Math.min(w * dpr, 2600);
    if (p.canvas.width >= want * 0.9) continue;
    const vp = p.page.getViewport({ scale: want / p.vp1.width });
    const c = document.createElement("canvas"); c.width = vp.width; c.height = vp.height;
    await p.page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    if (run !== sharpen.run) return;
    p.canvas.replaceWith(c); p.canvas = c;
  }
  if (marking) for (const n of marking.layers.keys()) fitInk(n);
}

async function loadOriginal() {
  const o = job.original;
  if (!o || !o.preview) return;
  const url = `/api/jobs/${job.id}/original?v=${job.id}`;
  const box = $("#pages-orig");
  try {
    if (o.kind === "image") {
      const img = el("img"); img.src = url; img.alt = "Original";
      await img.decode();
      const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      const page = el("div", "page"); page.style.aspectRatio = `${c.width} / ${c.height}`;
      page.append(c, el("div", "marks"));
      box.innerHTML = ""; box.append(page);
      pageInfo.original = [{ box: page, canvas: c }];
    } else await renderPdf(url, box, "original");
  } catch (e) { console.error(e); }
}

async function loadPreview(outputs, first) {
  if (!outputs || !outputs.preview) return;
  const url = `/api/jobs/${job.id}/file/${outputs.preview}?v=${Date.now()}`;
  const before = first ? null : snapshot(pageInfo.new);
  try {
    await renderPdf(url, $("#pages"), "new");
    hasPreview = true;
  } catch (e) { console.error(e); }
  setUpdating(false);
  renderDrafting();
  if (before && !REDUCED) highlightChanges(before, pageInfo.new);
  // PDF: the real PDF, or for Word jobs the PDF preview of the Word file. Word: only for Word jobs.
  const pdfFile = outputs.pdf || outputs.preview;
  setMenuItem($("#dl-pdf"), pdfFile);
  setMenuItem($("#dl-docx"), outputs.docx);
  for (const [id, f] of [["#share-pdf", pdfFile], ["#share-docx", outputs.docx]]) {
    const a = $(id); a.dataset.file = f || ""; a.classList.toggle("disabled", !f); a.setAttribute("aria-disabled", String(!f));
    a.title = f ? "" : "Only for Word documents";
  }
  $("#doc-actions").hidden = false;
  if (view === "new") setView("new");
  renderSave();
}

// --- "what changed": compare the old and new pages, sweep a highlighter over the differences ---
const GRID = 6; // px cells on a 150-px-wide thumbnail
function thumbData(canvas) {
  const w = 150, h = Math.round((canvas.height / canvas.width) * w);
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(canvas, 0, 0, w, h);
  return g.getImageData(0, 0, w, h);
}
function snapshot(pages) { return pages.map((p) => thumbData(p.canvas)); }
function highlightChanges(before, pages) {
  if (before.length !== pages.length) return;
  pages.forEach((p, n) => {
    const a = before[n], b = thumbData(p.canvas);
    if (a.width !== b.width || a.height !== b.height) return;
    const cols = Math.ceil(a.width / GRID), rows = Math.ceil(a.height / GRID);
    const hit = new Uint8Array(cols * rows);
    let count = 0;
    for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
      const k = (y * a.width + x) * 4;
      const d = Math.abs(a.data[k] - b.data[k]) + Math.abs(a.data[k + 1] - b.data[k + 1]) + Math.abs(a.data[k + 2] - b.data[k + 2]);
      if (d > 90) { const ci = Math.floor(y / GRID) * cols + Math.floor(x / GRID); if (!hit[ci]) { hit[ci] = 1; count++; } }
    }
    if (!count || count > cols * rows * 0.35) return; // nothing, or the whole page moved: skip
    // group touching cells into boxes
    const seen = new Uint8Array(cols * rows), boxes = [];
    for (let i = 0; i < hit.length; i++) {
      if (!hit[i] || seen[i]) continue;
      let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; const st = [i]; seen[i] = 1;
      while (st.length) {
        const c = st.pop(), cx = c % cols, cy = Math.floor(c / cols);
        x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx, ny = cy + dy, ni = ny * cols + nx;
          if (nx >= 0 && ny >= 0 && nx < cols && ny < rows && hit[ni] && !seen[ni]) { seen[ni] = 1; st.push(ni); }
        }
      }
      boxes.push([x0, y0, x1 + 1, y1 + 1]);
    }
    const layer = p.box.querySelector(".marks");
    boxes.slice(0, 12).forEach(([x0, y0, x1, y1], k) => {
      const h = el("i", "hl");
      Object.assign(h.style, { left: `${(x0 / cols) * 100 - 0.6}%`, top: `${(y0 / rows) * 100 - 0.3}%`,
        width: `${((x1 - x0) / cols) * 100 + 1.2}%`, height: `${((y1 - y0) / rows) * 100 + 0.6}%`,
        animationDelay: `${k * 120}ms` });
      layer.append(h);
      setTimeout(() => h.remove(), 4200 + k * 120);
    });
    if (n === 0 || boxes.length) setTimeout(() => layer.querySelector(".hl")?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
  });
}

// --- point at text on the page: a red circle draws itself around it ---
async function pointAt(text, which) {
  const key = which === "original" ? "original" : "new";
  if (!pageInfo[key].length) return;
  if (key !== view) setView(key);
  const want = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!want) return;
  for (const p of pageInfo[key]) {
    if (!p.page) continue;
    const tc = await p.page.getTextContent();
    let joined = "", spans = [];
    for (const it of tc.items) {
      if (!it.str) continue;
      const s = (joined && !joined.endsWith(" ") ? " " : "") + it.str;
      spans.push({ from: joined.length, to: joined.length + s.length, it });
      joined += s;
    }
    const norm = joined.replace(/\s+/g, " ").toLowerCase();
    // map collapsed-space index back roughly: search in a version with single spaces
    const at = norm.indexOf(want);
    if (at < 0) continue;
    const ratio = joined.length / Math.max(norm.length, 1);
    const a0 = at * ratio, a1 = (at + want.length) * ratio;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const s of spans) {
      if (s.to <= a0 || s.from >= a1) continue;
      const [, , , , e, f] = s.it.transform;
      // a text item is often a whole line: take just the matching part, by character position
      const len = Math.max(s.to - s.from, 1);
      const f0 = (Math.max(a0, s.from) - s.from) / len, f1 = (Math.min(a1, s.to) - s.from) / len;
      const xa = e + s.it.width * f0, xb = e + s.it.width * f1;
      const r = p.vp1.convertToViewportRectangle([xa, f - 2, xb, f + (s.it.height || 10)]);
      x0 = Math.min(x0, r[0], r[2]); x1 = Math.max(x1, r[0], r[2]);
      y0 = Math.min(y0, r[1], r[3]); y1 = Math.max(y1, r[1], r[3]);
    }
    if (x1 < 0) continue;
    drawCircle(p, x0, y0, x1, y1);
    return;
  }
}
function drawCircle(p, x0, y0, x1, y1) {
  clearPointer();
  const W = p.vp1.width, H = p.vp1.height, pad = 7;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2 + pad + 4, ry = (y1 - y0) / 2 + pad;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("class", "pointer");
  // a slightly hand-drawn loop: an ellipse path that overshoots its start
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  const pts = [];
  for (let t = -0.15; t <= Math.PI * 2 + 0.35; t += 0.12) {
    const wob = 1 + 0.04 * Math.sin(t * 3);
    pts.push(`${(cx + rx * wob * Math.cos(t)).toFixed(1)},${(cy + ry * wob * Math.sin(t) - (t > Math.PI * 2 ? 3 : 0)).toFixed(1)}`);
  }
  path.setAttribute("d", "M" + pts.join(" L"));
  svg.append(path);
  p.box.querySelector(".marks").append(svg);
  const len = path.getTotalLength(); path.style.strokeDasharray = len; path.style.strokeDashoffset = REDUCED ? 0 : len;
  requestAnimationFrame(() => (path.style.strokeDashoffset = 0));
  setTimeout(() => svg.scrollIntoView({ behavior: REDUCED ? "auto" : "smooth", block: "center" }), 60);
}
function clearPointer() { for (const s of $$(".pointer")) s.remove(); }

// ---------------- attention: at most one thing glows at a time ----------------
// yellow = tap here next · red = a problem, or something waiting on him · green (brief) = done.
// Colour means only this, so he learns to follow it.
let attnEl = null;
function attention(node, kind = "next", ms = 15000) {
  clearTimeout(attention.t);
  attnEl?.classList.remove("attn-next", "attn-problem", "attn-done");
  attnEl = node || null;
  if (!node) return;
  void node.offsetWidth;  // restart the animation
  node.classList.add(`attn-${kind}`);
  attention.t = setTimeout(() => { if (attnEl === node) attention(null); }, kind === "done" ? 1400 : ms);
  if (kind !== "done") node.addEventListener("pointerdown", () => { if (attnEl === node) attention(null); }, { once: true });
}
// show_where: the agent makes a button glow to show him where to tap
const WHERE = { pen: "#pen", photo: "#plus", mic: "#chat-mic", send: "#send", download: "#dl", share: "#share", print: "#print",
  saved: "#sync", questions: "#dock", document: "#pages", original: "#view-seg", zoom: "#zoom" };
function showWhere(target) {
  let node = WHERE[target] && $(WHERE[target]);
  if (!node) return;
  if (!WIDE.matches) {  // phone: one side at a time; point at the other side's tab first
    const side = node.closest("#doc") ? "doc" : node.closest("#chat") ? "chat" : null;
    if (side && !node.offsetParent)
      node = $(`[data-tab="${side}"]`);
  }
  if (!node.offsetParent) return;  // not on screen at all (e.g. no pen on a phone)
  node.scrollIntoView({ block: "nearest", behavior: REDUCED ? "auto" : "smooth" });
  attention(node, "next");
}

// ---------------- pen marking (tablet) ----------------
let marking = null; // { key, strokes: Map(pageIdx → [[{x,y,p}]]), layers: [] }
function penHintOnce() {
  if ($("#pen").hidden) return;
  let seen = false; try { seen = localStorage.getItem("penHint") === "1"; } catch { }
  if (seen) return;
  attention($("#pen"), "next", 6000);
  try { localStorage.setItem("penHint", "1"); } catch { }
}
$("#pen").onclick = () => startMarking();
$("#pen-cancel").onclick = async () => {
  if (!marking) return;
  const any = [...marking.strokes.values()].some((s) => s.length);
  if (any && !await confirmBox("Throw away all your pen marks and go back?", "Throw away", "Keep marking")) return;
  stopMarking();
};
$("#pen-undo").onclick = () => {  // undoes the last line drawn or the last rubbing out
  if (!marking || !marking.history.length) return;
  const { n, prev } = marking.history.pop();
  marking.strokes.set(n, prev); redrawInk(n);
};
// The eraser button (Pen / Eraser switch) is still being tried out: it only shows when the app is
// opened with ?eraser in the address. Without it, the pen's side button still erases.
const ERASER_TOOL = new URLSearchParams(location.search).has("eraser");
$("#pen-tool").hidden = !ERASER_TOOL;
$("#hint-erase").hidden = ERASER_TOOL; $("#hint-eraser").hidden = !ERASER_TOOL;
for (const b of $$("#pen-tool button")) b.onclick = () => setPenTool(b.dataset.tool);
function setPenTool(tool) {
  if (marking) marking.tool = tool;
  for (const b of $$("#pen-tool button")) b.classList.toggle("on", b.dataset.tool === tool);
  $("#desk").classList.toggle("erasing", tool === "eraser");
}
// A small yes / no box (bigger and clearer than the browser's own confirm()).
function confirmBox(text, yes, no, look = "danger") {  // → true / false; null if tapped outside
  const box = $("#confirm");
  $("#confirm-text").textContent = text; $("#confirm-yes").textContent = yes; $("#confirm-no").textContent = no; $("#confirm-no").hidden = !no;
  $("#confirm-yes").className = `btn ${look}`;
  box.hidden = false;
  return new Promise((done) => {
    const close = (v) => { box.hidden = true; box.onclick = null; done(v); };
    $("#confirm-yes").onclick = () => close(true);
    $("#confirm-no").onclick = () => close(false);
    box.onclick = (e) => { if (e.target === box) close(null); };
  });
}
$("#pen-send").onclick = () => sendMarks();

// Marking opens a full-screen view of just the document. Two fingers zoom / move it; the pen draws.
// Ink is stored in page coordinates (0–1), and line width as a share of the page width, so it
// stays in place at any zoom and looks the same thickness on screen as it was drawn.
function startMarking() {
  const pages = pageInfo[view];
  if (!pages.length) return;
  // history: each page's lines before each change, so Undo steps back through drawing and rubbing out
  marking = { key: view, strokes: new Map(), history: [], layers: [], tool: "pen" };
  setPenTool("pen");
  $("#pen").hidden = true; $("#pen-bar").hidden = false; $("#pen-hint").hidden = false; $("#view-seg").classList.add("locked");
  $("#job").classList.add("marking-full"); document.body.classList.add("marking-full");
  $("#desk").classList.add("marking");
  renderPill();
  pages.forEach((p, n) => {
    const ink = document.createElement("canvas"); ink.className = "ink";
    p.box.append(ink); marking.layers[n] = ink;
    fitInk(n);
    let cur = null, erasing = false;
    // The pen's side button (barrel button, or the eraser end) turns it into an eraser.
    const eraserOn = (e) => (e.buttons & 2) || (e.buttons & 32) || e.button === 2 || e.button === 5;
    ink.addEventListener("pointerdown", (e) => {
      const penLike = e.pointerType === "pen" || (e.pointerType === "mouse" && new URLSearchParams(location.search).has("pen"));
      if (!penLike) return;  // fingers move / zoom the page (pointer code on the desk)
      e.preventDefault(); e.stopPropagation(); try { ink.setPointerCapture(e.pointerId); } catch { }
      erasing = marking.tool === "eraser" || eraserOn(e) ? { saved: false } : false;
      if (erasing) { cur = null; return eraseAt(n, e, erasing); }
      cur = [];
      const list = marking.strokes.get(n) || [];
      marking.history.push({ n, prev: list.slice() });
      marking.strokes.set(n, [...list, cur]);
      addPoint(e);
    });
    ink.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      if (erasing) { e.preventDefault(); return eraseAt(n, e, erasing); }
      if (!cur) return;
      e.preventDefault();
      const evs = e.getCoalescedEvents?.();
      for (const ce of evs?.length ? evs : [e]) addPoint(ce);
    });
    ink.addEventListener("contextmenu", (e) => e.preventDefault());  // side button must not open a menu
    const end = () => { cur = null; erasing = false; };
    ink.addEventListener("pointerup", end); ink.addEventListener("pointercancel", end);
    function addPoint(e) {
      const rr = ink.getBoundingClientRect();
      const w = (1.4 + 3.2 * (e.pressure || 0.5)) / (800 * zoom);  // share of page width
      cur.push({ x: (e.clientX - rr.left) / rr.width, y: (e.clientY - rr.top) / rr.height, w });
      const k = cur.length;
      if (k > 1) drawSeg(ink.getContext("2d"), ink.width, ink.height, cur[k - 2], cur[k - 1]);
    }
  });
  sharpenSoon();
}
function eraseAt(n, e, gesture) {  // remove any of his lines passing near the pen tip
  const ink = marking.layers[n], r = ink.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top, R = 14;  // screen pixels
  const near = (a, b) => {  // distance from the pen tip to the segment a–b, in screen pixels
    const ax = a.x * r.width, ay = a.y * r.height, bx = b.x * r.width, by = b.y * r.height;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) < R;
  };
  const list = marking.strokes.get(n) || [];
  const keep = list.filter((s) => !(s.length === 1 ? near(s[0], s[0]) : s.some((p, i) => i && near(s[i - 1], p))));
  if (keep.length === list.length) return;
  if (!gesture.saved) { marking.history.push({ n, prev: list }); gesture.saved = true; }  // one Undo per rub
  marking.strokes.set(n, keep); redrawInk(n);
}
function fitInk(n) {  // ink canvas at the page's on-screen size (sharp after zooming)
  const ink = marking.layers[n]; if (!ink) return;
  const r = ink.parentElement.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2.5);
  const w = Math.round(Math.min(r.width * dpr, 2600)), h = Math.round(w * (r.height / r.width));
  if (ink.width === w && ink.height === h) return;
  ink.width = w; ink.height = h;
  redrawInk(n);
}
function drawSeg(g, W, H, a, b) {
  g.strokeStyle = "#d4241b"; g.lineCap = "round"; g.lineJoin = "round";
  g.lineWidth = Math.max(1, b.w * W);
  g.beginPath(); g.moveTo(a.x * W, a.y * H); g.lineTo(b.x * W, b.y * H); g.stroke();
}
function paintStrokes(g, W, H, strokes) {
  for (const s of strokes || []) for (let i = 1; i < s.length; i++) drawSeg(g, W, H, s[i - 1], s[i]);
}
function redrawInk(n) {
  const ink = marking.layers[n];
  const g = ink.getContext("2d"); g.clearRect(0, 0, ink.width, ink.height);
  paintStrokes(g, ink.width, ink.height, marking.strokes.get(n));
}
function stopMarking() {
  if (!marking) return;
  for (const l of marking.layers) l?.remove();
  marking = null;
  $("#pen-bar").hidden = true; $("#pen-hint").hidden = true; $("#view-seg").classList.remove("locked");
  $("#job").classList.remove("marking-full"); document.body.classList.remove("marking-full");
  $("#desk").classList.remove("marking");
  setView(view);
  sharpenSoon();
  renderPill();
}
async function sendMarks() {
  if (!marking) return;
  const pages = pageInfo[marking.key];
  const fd = new FormData();
  let any = false;
  for (const [n, strokes] of marking.strokes) {
    if (!strokes.length) continue;
    any = true;
    const src = pages[n].canvas;
    const c = document.createElement("canvas"); c.width = src.width; c.height = src.height;
    const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0); paintStrokes(g, c.width, c.height, strokes);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
    fd.append("marks", new File([blob], `page-${n + 1}.jpg`, { type: "image/jpeg" }));
  }
  if (!any) return toast("Mark something on the page first.");
  const text = $("#chat-text").value.trim();
  fd.append("text", text); fd.append("marks_on", marking.key);
  for (const p of $("#chat-text").spoken || []) fd.append("spoken", p);
  $("#pen-send").disabled = true;
  const ok = await sendMessage(fd);  // if it fails, the marks stay on the page to try again
  $("#pen-send").disabled = false;
  if (!ok) return;
  $("#chat-text").value = ""; $("#chat-text").spoken = [];
  stopMarking();
}

function setMenuItem(a, file) {
  a.classList.toggle("disabled", !file);
  a.setAttribute("aria-disabled", String(!file));
  if (file) { a.href = `/api/jobs/${job.id}/file/${file}?download=1`; a.title = ""; }
  else { a.removeAttribute("href"); a.title = "Only for Word documents"; }
}

// dropdown menus (Download, Share, +)
function closeMenus() {
  for (const m of $$(".menu")) m.hidden = true;
  for (const b of $$("[data-menu]")) b.setAttribute("aria-expanded", "false");
}
for (const b of $$("[data-menu]")) {
  const m = $("#" + b.dataset.menu);
  b.onclick = (e) => { e.stopPropagation(); const open = m.hidden; closeMenus(); m.hidden = !open; b.setAttribute("aria-expanded", String(open)); };
  m.addEventListener("click", (e) => { if (e.target.closest(".disabled")) { e.preventDefault(); e.stopPropagation(); return; } closeMenus(); });
}
document.addEventListener("click", closeMenus);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenus(); if (!$("#picker").hidden) closePicker(); } });

// ---------------- print ----------------
// Android cannot print a PDF shown inside a page, so the pages are drawn as pictures (about 200 dpi)
// and only those are printed. For a Word document this prints its PDF preview.
async function printDocument() {
  const file = job?.outputs && (job.outputs.pdf || job.outputs.preview);
  if (!file) return;
  const button = $("#print"), out = $("#printout");
  button.disabled = true; toast("Getting the pages ready to print…", 8000);
  try {
    const pdf = await pdfjsLib.getDocument(`/api/jobs/${job.id}/file/${file}?v=${Date.now()}`).promise;
    const pages = [];
    let size;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      size ||= page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: 200 / 72 });
      const c = document.createElement("canvas"); c.width = vp.width; c.height = vp.height;
      await page.render({ canvasContext: c.getContext("2d"), viewport: vp, intent: "print" }).promise;
      const img = new Image(); img.src = c.toDataURL("image/jpeg", 0.92);
      await img.decode();
      pages.push(img);
    }
    const paper = el("style", null, `@page { size: ${size.width}pt ${size.height}pt; margin: 0; }`);
    out.replaceChildren(paper, ...pages);  // left in place: the tablet reads it after print() returns
    $("#toast").hidden = true;
    window.print();
  } catch (e) {
    console.error(e);
    toast("Could not get it ready to print. Please try again.");
  } finally {
    button.disabled = false;
  }
}
$("#print").onclick = printDocument;

// ---------------- share (real file, via the phone's share sheet → WhatsApp etc.) ----------------
// Chrome only lets a web page hand some kinds of file to the share sheet (PDF yes, Word no).
function shareable(type, name) {
  return !!navigator.canShare?.({ files: [new File([""], name, { type })] });
}
async function shareFile(name) {
  const ext = name.split(".").pop();
  const url = `/api/jobs/${job.id}/file/${name}`;
  const fname = `${(job.title || "document").replace(/[\\/:*?"<>|]+/g, " ").trim()}.${ext === "docx" ? "docx" : "pdf"}`;
  const type = ext === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "application/pdf";
  if (ext === "docx" && !shareable(type, fname) && shareable("application/pdf", "a.pdf")) {
    const pdf = $("#share-pdf").dataset.file;
    const answer = await confirmBox("WhatsApp cannot take a Word file from here.\nA PDF goes straight away.",
      "Send PDF", "I need Word", "primary");
    if (answer === null) return;
    if (answer && pdf) return shareFile(pdf);
    location.href = `${url}?download=1`;
    // stays on screen until he taps OK: he needs it while finding his way in WhatsApp
    return confirmBox(`The Word file is now in your Downloads.\n\nTo send it:\n1. Open WhatsApp and the chat\n2. Tap the paperclip 📎\n3. Tap Document\n4. Pick “${fname}”`,
      "OK", "", "primary");
  }
  try {
    const blob = await (await fetch(`${url}?share=1`)).blob();
    const file = new File([blob], fname, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: job.title });
      return;
    }
  } catch (e) {
    if (e.name === "AbortError") return; // he closed the share sheet
    console.error(e);
  }
  // sharing files needs https (the installed app / the internet address); on the home network just download
  location.href = `${url}?download=1`;
  toast("Downloaded. Sharing directly works from the installed app.", 5000);
}
$("#share-pdf").onclick = () => { const f = $("#share-pdf").dataset.file; if (f) shareFile(f); };
$("#share-docx").onclick = () => { const f = $("#share-docx").dataset.file; if (f) shareFile(f); };

// ---------------- saved-in-Nextcloud status ----------------
function renderSave(justSaved) {
  const a = $("#sync");
  const st = job && job.save_state;
  const built = hasPreview || (job && job.outputs && job.outputs.preview) || (job && job.preview_version);
  a.hidden = !built;
  if (!built) return;
  a.removeAttribute("href"); a.removeAttribute("target");
  if (st === "saved") {
    a.className = "sync ok" + (justSaved && !REDUCED ? " just" : "");
    a.replaceChildren(icon("cloud-ok"), el("span", null, "Saved"));
    a.title = "Open in Nextcloud"; a.href = `/api/jobs/${job.id}/nextcloud`; a.target = "_blank"; a.rel = "noopener";
  } else {
    a.className = st === "changed" ? "sync warn" : "sync";
    a.replaceChildren(icon("cloud-off"), el("span", null, st === "changed" ? "Changes not saved" : "Not saved"));
    a.title = "Tap to save it in Nextcloud";
  }
}
$("#sync").onclick = (e) => {
  if (job.save_state === "saved") return; // the link opens Nextcloud
  e.preventDefault();
  sendText(job.save_state === "changed" ? "Please save the changes in Nextcloud." : "Please save this in my Nextcloud.");
};

// ---------------- updates: a new deploy reaches the installed app by itself ----------------
// The page knows its build id; when the server has a newer one, reload at a moment when nothing
// he is doing would be lost (he stays on the same screen: the address keeps the document).
const BUILD = document.querySelector('meta[name="build"]')?.content;
let updateReady = false;
function safeToReload() {
  if (marking || !$("#picker").hidden) return false;
  const a = attach;
  if (a.content.files.length || a.content.nc.length || a.chat.files.length || a.chat.nc.length) return false;
  if ($$("textarea").some((t) => t.value.trim())) return false;
  if (dockHasInput()) return false;  // he is half way through a question
  return true;
}
function maybeReload() { if (updateReady && safeToReload()) location.reload(); }
async function checkUpdate() {
  if (!BUILD || updateReady) return maybeReload();
  try {
    const r = await fetch("/api/version", { cache: "no-store" });
    if (r.ok && (await r.json()).build !== BUILD) updateReady = true;
  } catch { }
  maybeReload();
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkUpdate(); });
window.addEventListener("focus", checkUpdate);
window.addEventListener("hashchange", maybeReload);
setInterval(checkUpdate, 5 * 60 * 1000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
route();
