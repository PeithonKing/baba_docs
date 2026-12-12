// What he does in the app (taps, screens, pen, share, zoom, errors), so his difficulties can be found
// later (app/track.py keeps it on the home server only). NEVER any typed words, document text or
// file names: only which control, which screen, and counts. It must never get in his way: every
// part is wrapped, and a failed send is simply dropped.
(() => {
  let buf = [], lastTap = 0, screen = "", strokes = 0, erased = 0;
  const $ = (s) => document.querySelector(s);
  const safe = (fn) => (...a) => { try { fn(...a); } catch { /* never disturb the app */ } };
  // Fixed wording of the app itself. Any other button text may come from a document, so it is left out.
  const WORDS = new Set(["Home", "Next", "Add", "Start", "Cancel", "Skip for now", "Saved", "Not saved", "Changes not saved"]);

  function state() {
    const s = {};
    const dock = $("#dock");
    if (dock && !dock.hidden) s.q = (dock.textContent.match(/(\d+) of (\d+)/) || [])[0] || "1 of 1";
    if (screen.startsWith("job")) s.tab = $(".seg [data-tab].on")?.dataset.tab;
    if (document.body.classList.contains("marking-full")) s.pen = 1;
    return s;
  }
  function log(e, more) {
    buf.push({ at: Date.now(), e, s: screen, ...state(), ...more });
    if (buf.length >= 40) flush();
  }
  function flush() {
    if (!buf.length) return;
    const body = new Blob([JSON.stringify(buf.splice(0, 100))], { type: "application/json" });
    navigator.sendBeacon?.("/api/track", body);
  }

  // Which screen: the first part of the address, plus the document id (never a path or a name).
  function where() {
    const [first = "home", second = ""] = location.hash.replace(/^#\/?/, "").split("/");
    return /^\d{8}-[0-9a-f]+$/.test(second) ? `${first} ${second}` : first.replace(/[^a-z]/g, "") || "home";
  }
  // A short name for a control: its id, or its data-* value, or its kind and position.
  function name(el) {
    if (el.id) return el.id;
    const d = el.dataset;
    for (const k of ["src", "tab", "view", "layout", "tool", "format", "menu"]) if (d[k]) return `${k}:${d[k]}`;
    const kind = el.classList[0] || el.tagName.toLowerCase();
    const n = [...(el.parentElement?.children || [])].filter((c) => c.classList[0] === el.classList[0]).indexOf(el);
    const holder = el.closest("[id]")?.id;
    return `${holder ? holder + " " : ""}${kind} #${n + 1}`;
  }

  document.addEventListener("click", safe((ev) => {
    lastTap = Date.now();
    const el = ev.target.closest("button,a,input,textarea,label,summary,select,[role=menuitem],.tile,.row,.chip");
    if (!el) {
      if (ev.target.closest("canvas,.page")) return log("tap", { w: "document page" });
      return log("dead tap", { w: ev.target.closest("[id]")?.id || ev.target.tagName.toLowerCase() });
    }
    const text = el.textContent.trim();
    log("tap", { w: name(el), ...(WORDS.has(text) && { label: text }),
                 ...(el.classList.contains("disabled") && { off: 1 }) });
  }), true);

  const moved = safe(() => {
    const now = where();
    if (now === screen) return;
    screen = now;
    // a new screen without a tap just before it = the tablet's own Back button or gesture
    log("screen", Date.now() - lastTap > 1200 ? { via: "back button" } : {});
  });
  window.addEventListener("hashchange", moved);
  window.addEventListener("popstate", moved);

  document.addEventListener("visibilitychange", safe(() => {
    log(document.visibilityState === "hidden" ? "left the app" : "came back");
    if (document.visibilityState === "hidden") flush();
  }));
  window.addEventListener("pagehide", safe(flush));
  window.addEventListener("offline", safe(() => log("network lost")));
  window.addEventListener("online", safe(() => log("network back")));
  const failed = safe((what, at) => log("error", { w: what, ...(at && { at_line: at }) }));
  window.addEventListener("error", (e) => failed(e.error?.name || "Error", `${(e.filename || "").split("/").pop().split("?")[0]}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => failed(e.reason?.name || "rejection"));

  // Pinch zoom of the whole app.
  let pinch, scale = 1;
  window.visualViewport?.addEventListener("resize", () => {
    clearTimeout(pinch);
    pinch = setTimeout(safe(() => {
      const now = Math.round(visualViewport.scale * 10) / 10;
      if (now !== scale) log("pinch zoom", { w: `${(scale = now)}x` });
    }), 800);
  });

  // Pen strokes (counted, not recorded); the side button or eraser end counts as rubbing out.
  document.addEventListener("pointerdown", safe((e) => {
    if (e.pointerType === "touch" || !e.target.closest("canvas.ink")) return;
    if ((e.buttons & 34) || $("#desk")?.classList.contains("erasing")) erased++;
    else strokes++;
  }), true);

  // Files picked from the camera / gallery / device (how many, never their names).
  document.addEventListener("change", safe((e) => {
    if (e.target.type === "file" && e.target.files.length) log("picked files", { w: e.target.id, n: e.target.files.length });
  }), true);

  // Share sheet: which kind of file, and whether it was sent or closed. (Android does not say where to.)
  if (navigator.share) {
    const share = navigator.share.bind(navigator);
    navigator.share = async (data) => {
      const w = data?.files?.[0]?.type === "application/pdf" ? "PDF" : "Word";
      try {
        await share(data);
        safe(log)("shared", { w });
      } catch (e) {
        safe(log)(e.name === "AbortError" ? "share cancelled" : "share failed", { w });
        throw e;
      }
    };
  }

  // Things that show up as a change on the screen: pen mode, voice typing, the yes/no box, document zoom.
  const watch = (el, attr, fn) => el && new MutationObserver(safe(fn))
    .observe(el, attr === "text" ? { childList: true, characterData: true, subtree: true } : { attributes: true, attributeFilter: [attr] });
  let pen = false;
  watch(document.body, "class", () => {
    const on = document.body.classList.contains("marking-full");
    if (on === pen) return;
    pen = on;
    if (on) { strokes = erased = 0; log("pen opened"); }
    else log("pen closed", { strokes, erased });
  });
  for (const mic of [$("#chat-mic"), $("#content-mic")]) {
    let was = false;
    watch(mic, "class", () => {
      const on = mic.classList.contains("listening");
      if (on !== was) log((was = on) ? "mic on" : "mic off", { w: mic.id });
    });
  }
  watch($("#confirm"), "hidden", () => { if (!$("#confirm").hidden) log("asked yes/no", { strokes }); });
  let zoomed, level = "100%";
  watch($("#zoom-level"), "text", () => {
    clearTimeout(zoomed);
    zoomed = setTimeout(safe(() => {
      const now = $("#zoom-level").textContent;
      if (now !== level) log("document zoom", { w: (level = now) });  // not when a document just opens
    }), 800);
  });

  screen = where();
  log("opened", { w: `${innerWidth}x${innerHeight}`, how: performance.getEntriesByType("navigation")[0]?.type });
  setInterval(safe(flush), 10000);
})();
