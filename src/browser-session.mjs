import fs from "node:fs";
import path from "node:path";
import { ensureDir, scrubSensitiveText, sleep, waitUntil } from "./utils.mjs";

/**
 * Keeps a page away from the user's real clipboard, printer and mail program.
 * Copy and paste keep working inside the test through a private clipboard that lives in the page.
 */
export const PRIVATE_IO_SHIM = `
(() => {
  if (window.__ghostClipboard) return;
  let store = { "text/plain": "" }; const events = [];
  window.__ghostClipboard = { read: () => store["text/plain"], write: (t) => { store = { "text/plain": String(t) }; }, events };
  const isField = (e) => e && (e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && e.selectionStart != null));
  const fire = (kind, data) => { const d = new DataTransfer(); for (const [k, v] of Object.entries(data)) if (typeof v === "string") d.setData(k, v); const e = new ClipboardEvent(kind, { clipboardData: d, bubbles: true, cancelable: true, composed: true }); return { stopped: !(document.activeElement || document.body || document).dispatchEvent(e), d }; };
  const edit = document.execCommand.bind(document);
  const copy = (cut) => {
    const el = document.activeElement, text = isField(el) ? el.value.slice(el.selectionStart, el.selectionEnd) : String(getSelection() || "");
    const { stopped, d } = fire(cut ? "cut" : "copy", {});
    if (stopped) { store = {}; for (const t of d.types) store[t] = d.getData(t); if (!store["text/plain"]) store["text/plain"] = ""; }
    else if (text) { store = { "text/plain": text }; if (cut) edit("delete"); } else return false;
    return true;
  };
  const paste = () => { if (!fire("paste", store).stopped && store["text/plain"]) edit("insertText", false, store["text/plain"]); return true; };
  Document.prototype.execCommand = function (cmd, ui, value) {
    const c = String(cmd).toLowerCase();
    return c === "copy" ? copy(false) : c === "cut" ? copy(true) : c === "paste" ? paste() : edit(cmd, ui, value);
  };
  if (window.Clipboard) Object.assign(Clipboard.prototype, {
    writeText: async (t) => { store = { "text/plain": String(t) }; }, readText: async () => store["text/plain"] || "",
    write: async (items) => { const next = {}; for (const i of items) for (const t of i.types) { const b = await i.getType(t); next[t] = /^text\\//.test(t) ? await b.text() : b; } store = { "text/plain": "", ...next }; },
    read: async () => [new ClipboardItem(Object.fromEntries(Object.entries(store).filter(([, v]) => v).map(([t, v]) => [t, v instanceof Blob ? v : new Blob([v], { type: t })])))],
  });
  addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const k = e.key.toLowerCase(), mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    const act = (mod && k === "c") || (e.ctrlKey && k === "insert") ? () => copy(false) : (mod && k === "x") || (e.shiftKey && k === "delete") ? () => copy(true) : (mod && k === "v") || (e.shiftKey && k === "insert") ? paste : null;
    if (act) { e.preventDefault(); act(); }
  });
  window.print = () => { events.push({ type: "print" }); dispatchEvent(new Event("beforeprint")); dispatchEvent(new Event("afterprint")); };
  // Links to other programs (mailto:, steam:, custom schemes) are noted, not opened.
  const web = /^(https?|blob|data|about|javascript|file|chrome-extension|ws|wss|filesystem):/i;
  addEventListener("click", (e) => { const a = e.composedPath().find((n) => n.tagName === "A" && n.href); if (a && !e.defaultPrevented && !web.test(a.href)) { e.preventDefault(); events.push({ type: "external-link", url: String(a.href).slice(0, 200) }); } });
  const open = window.open.bind(window);
  window.open = (u, ...r) => { if (u && /^[a-z][a-z0-9+.-]*:/i.test(u) && !web.test(u)) { events.push({ type: "external-link", url: String(u).slice(0, 200) }); return null; } return open(u, ...r); };
})();
`;

/** Answers alert, confirm and prompt at once. Unanswered, they freeze the page and with it the whole test. */
export function answerDialogs(cdp) {
  const state = { seen: [], policy: { accept: true } };
  cdp.on("Page.javascriptDialogOpening", (p, sessionId) => {
    const { accept, promptText } = state.policy;
    const answer = p.type === "beforeunload" ? true : accept;
    state.seen.push({ type: p.type, message: scrubSensitiveText(p.message), accepted: answer });
    cdp.send("Page.handleJavaScriptDialog", { accept: answer, ...(p.type === "prompt" ? { promptText: promptText ?? p.defaultPrompt ?? "" } : {}) }, 5000, sessionId).catch(() => {});
  });
  return state;
}

/** Everything that happens outside the first tab: downloads, and windows or tabs the page opens. */
export class BrowserCompanion {
  constructor({ client, port, mainTargetId, downloadDir, newClient, instrument }) {
    Object.assign(this, { client, port, mainTargetId, downloadDir, newClient, instrument });
    this.tabs = [];
    this.downloads = [];
    this.busy = Promise.resolve();
  }

  async start() {
    ensureDir(this.downloadDir);
    this.client.on("Browser.downloadWillBegin", (p) => this.downloads.push({ guid: p.guid, name: p.suggestedFilename, url: scrubSensitiveText(p.url).slice(0, 300), state: "inProgress" }));
    this.client.on("Browser.downloadProgress", (p) => { const d = this.downloads.find((x) => x.guid === p.guid); if (d) Object.assign(d, { state: p.state, bytes: p.receivedBytes, ...(p.filePath ? { path: p.filePath } : {}) }); });
    this.client.on("Target.targetCreated", ({ targetInfo: t }) => {
      if (t.type !== "page" || t.targetId === this.mainTargetId || /^(devtools|chrome):/.test(t.url)) return;
      const tab = { targetId: t.targetId, url: t.url, title: t.title, open: true };
      this.tabs.push(tab);
      tab.ready = this.adopt(tab).catch((err) => { tab.error = err.message; });
    });
    this.client.on("Target.targetInfoChanged", ({ targetInfo: t }) => { const tab = this.tabs.find((x) => x.targetId === t.targetId); if (tab) Object.assign(tab, { url: t.url, title: t.title }); });
    this.client.on("Target.targetDestroyed", ({ targetId }) => { const tab = this.tabs.find((x) => x.targetId === targetId); if (tab) tab.open = false; });
    await this.client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: path.resolve(this.downloadDir), eventsEnabled: true });
    await this.client.send("Target.setDiscoverTargets", { discover: true });
  }

  async adopt(tab) {
    tab.cdp = this.newClient(`ws://127.0.0.1:${this.port}/devtools/page/${tab.targetId}`);
    await tab.cdp.connect(8000);
    tab.page = await this.instrument(tab.cdp);
  }

  /** Waits for a tab the page opened whose address or title matches (any, when nothing is given). */
  async findTab(match, timeoutMs) {
    const tab = await waitUntil(async () => [...this.tabs].reverse().find((t) => t.open && (!match || `${t.url} ${t.title}`.includes(match))), timeoutMs, 60);
    await tab?.ready;
    return tab?.cdp ? tab : null;
  }

  async waitForDownload(action, timeoutMs) {
    const done = await waitUntil(async () => this.downloads.find((d) => !d.taken && d.state !== "inProgress" && (!action.name || d.name.includes(action.name))), timeoutMs, 60);
    if (!done) return { ok: false, error: `No download${action.name ? ` named '${action.name}'` : ""} finished within ${timeoutMs}ms` };
    done.taken = true;
    if (done.state !== "completed") return { ok: false, name: done.name, error: "The download was cancelled or failed" };
    const file = done.path || path.join(this.downloadDir, done.name);
    await waitUntil(async () => fs.existsSync(file), 2000, 40);
    if (!fs.existsSync(file)) return { ok: false, name: done.name, error: `The downloaded file is not at ${file}` };
    const bytes = fs.statSync(file).size;
    const text = action.contains != null ? fs.readFileSync(file, "utf8") : "";
    const error = action.contains != null && !text.includes(String(action.contains)) ? `${done.name} does not contain '${action.contains}'` : action.minBytes && bytes < action.minBytes ? `${done.name} has only ${bytes} bytes` : null;
    return { ok: !error, name: done.name, path: file, bytes, ...(error ? { error } : {}) };
  }

  /** Findings in the extra tabs, marked with where they came from. */
  findings(kind) {
    return this.tabs.flatMap((t) => (t.page?.[kind] || []).map((e) => ({ ...e, source: e.source || "tab", sourceUrl: e.sourceUrl || scrubSensitiveText(t.url) })));
  }

  close() {
    for (const t of this.tabs) t.cdp?.close();
    this.client.close();
  }
}

const MEDIA = { colorScheme: "prefers-color-scheme", reducedMotion: "prefers-reduced-motion", contrast: "prefers-contrast", forcedColors: "forced-colors" };

/** Steps about the page's surroundings. Returns null for steps that are not one of these. */
export async function sessionAction(cdp, action, timeoutMs, ctx) {
  const type = action.type || action.action;
  if (type === "onDialog") {
    if (!ctx.dialogs) return { action: type, ok: false, error: "Dialogs are not watched here" };
    ctx.dialogs.policy = { accept: action.accept !== false, promptText: action.promptText ?? action.text };
    return { action: type, ok: true, accept: ctx.dialogs.policy.accept };
  }
  if (type === "expectDialog") {
    const hit = await waitUntil(async () => ctx.dialogs?.seen.find((d) => !d.taken && (!action.text || d.message.includes(action.text))), timeoutMs, 50);
    if (hit) hit.taken = true;
    return hit ? { action: type, ok: true, message: hit.message, kind: hit.type } : { action: type, ok: false, error: `No dialog${action.text ? ` saying '${action.text}'` : ""} appeared within ${timeoutMs}ms` };
  }
  if (type === "upload") {
    const files = [].concat(action.files || action.file || action.path || []).map((f) => path.resolve(f));
    const missing = files.find((f) => !fs.existsSync(f));
    if (!files.length || missing) return { action: type, ok: false, error: missing ? `File not found: ${missing}` : "upload needs files" };
    const found = await cdp.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(action.selector || "input[type=file]")})` }, timeoutMs);
    if (!found.result?.objectId) return { action: type, ok: false, selector: action.selector, error: "Element not found" };
    await cdp.send("DOM.setFileInputFiles", { files, objectId: found.result.objectId }, timeoutMs);
    await sleep(Number(action.waitAfterMs ?? 100));
    return { action: type, ok: true, files: files.map((f) => path.basename(f)) };
  }
  if (type === "expectClipboard") {
    let got = null;
    const hit = await waitUntil(async () => {
      got = (await cdp.send("Runtime.evaluate", { expression: "window.__ghostClipboard ? window.__ghostClipboard.read() : null", returnByValue: true }, timeoutMs)).result?.value;
      return got != null && (action.exact ? got === String(action.text) : got.includes(String(action.text ?? "")));
    }, timeoutMs, 60);
    return { action: type, ok: Boolean(hit), text: scrubSensitiveText(String(got ?? "")).slice(0, 500), ...(hit ? {} : { error: `The page's clipboard holds '${String(got ?? "").slice(0, 80)}', expected '${action.text}'` }) };
  }
  if (type === "setClipboard") {
    await cdp.send("Runtime.evaluate", { expression: `window.__ghostClipboard.write(${JSON.stringify(String(action.text ?? ""))})` }, timeoutMs);
    return { action: type, ok: true };
  }
  if (type === "emulate") {
    const did = [];
    const features = Object.entries(MEDIA).filter(([k]) => action[k] != null).map(([k, name]) => ({ name, value: action[k] === true ? (k === "reducedMotion" ? "reduce" : "active") : String(action[k]) }));
    if (features.length || action.media != null) { await cdp.send("Emulation.setEmulatedMedia", { media: action.media || "", features }, timeoutMs); did.push(...features.map((f) => f.name), ...(action.media ? ["media"] : [])); }
    if (action.timezone != null) { await cdp.send("Emulation.setTimezoneOverride", { timezoneId: action.timezone }, timeoutMs); did.push("timezone"); }
    if (action.locale != null) { await cdp.send("Emulation.setLocaleOverride", { locale: action.locale }, timeoutMs); did.push("locale"); }
    if (action.cpuThrottle != null) { await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(action.cpuThrottle) }, timeoutMs); did.push("cpuThrottle"); }
    if (action.userAgent != null || action.locale != null) { const ua = action.userAgent ?? (await cdp.send("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true }, timeoutMs)).result.value; await cdp.send("Network.setUserAgentOverride", { userAgent: ua, ...(action.locale ? { acceptLanguage: action.locale } : {}) }, timeoutMs); did.push("userAgent"); }
    if (action.geolocation) { const g = action.geolocation; await cdp.send("Emulation.setGeolocationOverride", { latitude: g.latitude ?? g.lat, longitude: g.longitude ?? g.lng, accuracy: g.accuracy ?? 10 }, timeoutMs); did.push("geolocation"); }
    const grant = [...(action.geolocation ? ["geolocation"] : []), ...(action.permissions || [])];
    if (grant.length) { if (!ctx.companion) return { action: type, ok: false, error: "Permissions can only be granted in the browser" }; await ctx.companion.client.send("Browser.grantPermissions", { permissions: grant }, timeoutMs); did.push(...grant); }
    if (!did.length) return { action: type, ok: false, error: "emulate needs at least one of colorScheme, reducedMotion, contrast, forcedColors, media, timezone, locale, geolocation, permissions, cpuThrottle, userAgent" };
    return { action: type, ok: true, applied: [...new Set(did)] };
  }
  if (type === "waitForDownload") return ctx.companion ? { action: type, ...(await ctx.companion.waitForDownload(action, timeoutMs)) } : { action: type, ok: false, error: "Downloads are only watched in the browser" };
  return null;
}
