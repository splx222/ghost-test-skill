// Real pages for the browser features that go beyond clicking: frames, workers, gamepads, touch, drag and drop, media.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runBrowserTest } from "../src/browser.mjs";

const serve = (routes) => new Promise((resolve) => {
  const s = http.createServer((q, r) => {
    const body = routes[q.url.split("?")[0]];
    r.writeHead(body == null ? 404 : 200, { "content-type": q.url.endsWith(".js") ? "text/javascript" : "text/html" });
    r.end(body ?? "");
  }).listen(0, "127.0.0.1", () => resolve({ port: s.address().port, close: () => s.close() }));
});
const page = (body) => `<!doctype html><title>t</title><link rel=icon href="data:,">${body}`;

export async function browserFeatureTests(test, tmp) {
  let n = 0;
  const run = (target, actions = [], extra = {}) => runBrowserTest({ target, actions, artifactsDir: path.join(tmp, `bf-${n++}`), noFinalScreenshot: true, waitMs: 200, ...extra });
  const why = (r) => JSON.stringify({ s: r.summary, a: r.actions ?? r.actionResults, e: r.exceptions, c: r.consoleErrors }).slice(0, 1500);

  await test("frames: works inside a cross-origin iframe and catches its errors", async () => {
    const inner = await serve({ "/in": page('<button id=b onclick="this.textContent=\'done\'">go</button>'), "/bad": page("<script>setTimeout(()=>{throw new Error('frame boom')},50)</script>") });
    const outer = await serve({ "/": page(`<iframe id=f src="http://localhost:${inner.port}/in"></iframe>`), "/bad": page(`<iframe src="http://localhost:${inner.port}/bad"></iframe>`) });
    try {
      const good = await run(`http://127.0.0.1:${outer.port}/`, [{ type: "click", selector: "#b", frame: "/in" }, { type: "waitForText", selector: "#b", text: "done", frame: "/in" }]);
      assert.ok(good.ok, why(good));
      const none = await run(`http://127.0.0.1:${outer.port}/`, [{ type: "click", selector: "#b", frame: "/nowhere", timeoutMs: 800 }]);
      assert.ok(!none.ok, "a frame that does not exist must fail");
      const bad = await run(`http://127.0.0.1:${outer.port}/bad`, [], { waitMs: 500 });
      assert.ok(bad.exceptions.some((e) => /frame boom/.test(e.text)), why(bad));
    } finally { inner.close(); outer.close(); }
  });

  await test("workers: an error inside a web worker is caught", async () => {
    const s = await serve({ "/": page("<script>new Worker('/w.js')</script>"), "/w.js": "setTimeout(()=>{throw new Error('worker boom')},100)", "/ok": page("<script>new Worker('/ok.js')</script>"), "/ok.js": "postMessage(1)" });
    try {
      const bad = await run(`http://127.0.0.1:${s.port}/`, [], { waitMs: 700 });
      assert.ok(!bad.ok && /worker boom/.test(why(bad)), why(bad));
      const good = await run(`http://127.0.0.1:${s.port}/ok`, [], { waitMs: 400 });
      assert.ok(good.ok, why(good));
    } finally { s.close(); }
  });

  await test("gamepad: a game that polls the controller sees sticks and buttons", async () => {
    const s = await serve({ "/": page("<script>window.err=0;let x=0,j=0,c=0;addEventListener('gamepadconnected',()=>c++);(function f(){const g=navigator.getGamepads()[0];if(g){x+=g.axes[0];if(g.buttons[0].pressed)j=1}requestAnimationFrame(f)})()</script>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [
        { type: "gamepad", axes: [1, 0, 0, 0], buttons: { 0: 1 }, durationMs: 300 },
        { type: "waitForFunction", expression: "x>3 && j===1 && c===1" },
        { type: "eval", expression: "window.stop=x" }, { type: "wait", ms: 200 },
        { type: "waitForFunction", expression: "x===window.stop", timeoutMs: 500 }]);
      assert.ok(r.ok, why(r));
    } finally { s.close(); }
  });

  await test("touch: tap, swipe and pinch arrive as real touches", async () => {
    const s = await serve({ "/": page("<meta name=viewport content='width=device-width'><style>body{margin:0;height:100vh;touch-action:none}</style><script>let t=0,dx=0,m=0,sx;addEventListener('touchstart',e=>{t++;m=Math.max(m,e.touches.length);sx=e.touches[0].clientX});addEventListener('touchmove',e=>{m=Math.max(m,e.touches.length);dx=e.touches[0].clientX-sx})</script>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [
        { type: "tap", x: 100, y: 200 }, { type: "waitForFunction", expression: "t===1" },
        { type: "swipe", fromX: 50, fromY: 300, toX: 250, toY: 300 }, { type: "waitForFunction", expression: "dx>150 && t===2" },
        { type: "pinch", x: 180, y: 300, scale: 2 }, { type: "waitForFunction", expression: "m===2" }], { mobile: true, viewport: { width: 390, height: 700 } });
      assert.ok(r.ok, why(r));
    } finally { s.close(); }
  });

  await test("drag: HTML5 drag and drop delivers its data", async () => {
    const s = await serve({ "/": page("<div id=a draggable=true style='width:80px;height:40px;background:red'>a</div><div id=z style='width:200px;height:120px;background:#ddd'>z</div><script>a.ondragstart=e=>e.dataTransfer.setData('text/plain','card7');z.ondragover=e=>e.preventDefault();z.ondrop=e=>{e.preventDefault();z.textContent=e.dataTransfer.getData('text/plain')}</script>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [{ type: "drag", fromSelector: "#a", toSelector: "#z" }, { type: "waitForText", selector: "#z", text: "card7" }]);
      assert.ok(r.ok, why(r));
    } finally { s.close(); }
  });

  await test("media: sound is silenced without the page noticing", async () => {
    // One second of a loud tone as a WAV file.
    const rate = 8000, d = Buffer.alloc(44 + rate); d.write("RIFF", 0); d.writeUInt32LE(36 + rate, 4); d.write("WAVEfmt ", 8); d.writeUInt32LE(16, 16); d.writeUInt16LE(1, 20); d.writeUInt16LE(1, 22); d.writeUInt32LE(rate, 24); d.writeUInt32LE(rate, 28); d.writeUInt16LE(1, 32); d.writeUInt16LE(8, 34); d.write("data", 36); d.writeUInt32LE(rate, 40);
    for (let i = 0; i < rate; i++) d[44 + i] = 128 + Math.round(100 * Math.sin(i / 3));
    const s = await serve({ "/": page(`<script>const a=new Audio("data:audio/wav;base64,${d.toString("base64")}");a.volume=0.7;let done=0;a.onended=()=>done=1;let early;a.play().catch(e=>early=e.name)</script><button id=b onclick="a.play()">play</button>`) });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [{ type: "waitForFunction", expression: "early==='NotAllowedError'", timeoutMs: 3000 }, { type: "click", selector: "#b" }, { type: "waitForFunction", expression: "done===1", timeoutMs: 5000 }, { type: "waitForFunction", expression: "a.muted===false && a.volume===0.7", timeoutMs: 300 }]);
      assert.ok(r.ok, why(r));
      assert.ok(r.warnings.some((w) => /before any click/.test(w)), "says that early sound was refused");
    } finally { s.close(); }
  });

  await test("navigate: moving between pages keeps error catching switched on", async () => {
    const s = await serve({ "/": page("one"), "/two": page("<p id=p>two</p><script>setTimeout(()=>{throw new Error('second boom')},50)</script>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [{ type: "navigate", url: `http://127.0.0.1:${s.port}/two` }, { type: "waitForText", selector: "#p", text: "two" }], { waitMs: 200 });
      assert.ok(!r.ok && r.exceptions.some((e) => /second boom/.test(e.text)), why(r));
      const gone = await run(`http://127.0.0.1:${s.port}/`, [{ type: "navigate", url: "http://127.0.0.1:9/" }]);
      assert.ok(!gone.ok, "an address nobody answers must fail");
    } finally { s.close(); }
  });

  await test("extension: loads a browser extension, uses its popup, catches a background error", async () => {
    const dir = path.join(tmp, "ext");
    const write = (bg) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "x", version: "1", background: { service_worker: "bg.js" }, action: { default_popup: "p.html" }, permissions: ["storage"] }));
      fs.writeFileSync(path.join(dir, "p.html"), "<!doctype html><button id=b>0</button><script src=p.js></script>");
      fs.writeFileSync(path.join(dir, "p.js"), "b.onclick=async()=>{await chrome.storage.local.set({n:5});b.textContent=(await chrome.storage.local.get('n')).n}");
      fs.writeFileSync(path.join(dir, "bg.js"), bg);
    };
    write("");
    const good = await run("extension:p.html", [{ type: "click", selector: "#b" }, { type: "waitForText", selector: "#b", text: "5" }], { extension: dir });
    assert.ok(good.ok, why(good));
    write("setTimeout(()=>{throw new Error('bg boom')},100)");
    const bad = await run("extension:p.html", [], { extension: dir, waitMs: 700 });
    assert.ok(!bad.ok && /bg boom/.test(why(bad)), why(bad));
  });

  await test("dialogs: alert, confirm and prompt never freeze the test and can be answered", async () => {
    const s = await serve({ "/": page("<button id=a onclick=\"alert('hey');r.textContent='after'\">a</button><button id=c onclick=\"r.textContent='c:'+confirm('sure?')\">c</button><button id=p onclick=\"r.textContent='p:'+prompt('name','anon')\">p</button><p id=r></p>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [
        { type: "click", selector: "#a" }, { type: "waitForText", selector: "#r", text: "after" }, { type: "expectDialog", text: "hey" },
        { type: "click", selector: "#c" }, { type: "waitForText", selector: "#r", text: "c:true" },
        { type: "onDialog", accept: false }, { type: "click", selector: "#c" }, { type: "waitForText", selector: "#r", text: "c:false" },
        { type: "onDialog", promptText: "Nik" }, { type: "click", selector: "#p" }, { type: "waitForText", selector: "#r", text: "p:Nik" }]);
      assert.ok(r.ok, why(r));
      assert.equal(r.dialogs.length, 4);
      const none = await run(`http://127.0.0.1:${s.port}/`, [{ type: "expectDialog", timeoutMs: 400 }]);
      assert.ok(!none.ok);
    } finally { s.close(); }
  });

  await test("downloads: stay in the test's own folder and can be checked", async () => {
    const s = await serve({ "/": page("<a id=d download='ghost-dl.txt' href='data:text/plain,score%3D42'>d</a>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [{ type: "click", selector: "#d" }, { type: "waitForDownload", name: "ghost-dl", contains: "score=42", timeoutMs: 5000 }]);
      assert.ok(r.ok, why(r));
      assert.ok(path.resolve(r.actions[1].path).startsWith(path.resolve(tmp)), r.actions[1].path);
      assert.ok(!fs.existsSync(path.join(os.homedir(), "Downloads", "ghost-dl.txt")), "must not reach the user's Downloads folder");
      const bad = await run(`http://127.0.0.1:${s.port}/`, [{ type: "click", selector: "#d" }, { type: "waitForDownload", contains: "score=43", timeoutMs: 5000 }]);
      assert.ok(!bad.ok);
    } finally { s.close(); }
  });

  await test("tabs: a window the page opens can be used, and its errors count", async () => {
    const s = await serve({ "/": page("<button id=o onclick=\"window.open('/pop')\">o</button><a id=l target=_blank href='/bad'>l</a><p id=m></p><script>onmessage=e=>m.textContent=e.data</script>"), "/pop": page("<button id=x onclick=\"opener.postMessage('from popup','*')\">x</button>"), "/bad": page("<script>throw new Error('tab boom')</script>") });
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [
        { type: "click", selector: "#o" }, { type: "switchTab", url: "/pop" }, { type: "click", selector: "#x" }, { type: "closeTab" }, { type: "waitForText", selector: "#m", text: "from popup" }]);
      assert.ok(r.ok, why(r));
      const bad = await run(`http://127.0.0.1:${s.port}/`, [{ type: "click", selector: "#l" }, { type: "switchTab", url: "/bad" }, { type: "wait", ms: 200 }]);
      assert.ok(!bad.ok && bad.exceptions.some((e) => /tab boom/.test(e.text) && e.source === "tab"), why(bad));
      const none = await run(`http://127.0.0.1:${s.port}/`, [{ type: "switchTab", timeoutMs: 400 }]);
      assert.ok(!none.ok);
    } finally { s.close(); }
  });

  await test("clipboard: copy and paste work inside the page without reaching the user's clipboard", async () => {
    const s = await serve({ "/": page("<input id=i value='gold 77'><textarea id=t></textarea><button id=w onclick=\"navigator.clipboard.writeText('via api').then(()=>navigator.clipboard.readText()).then(x=>o.textContent=x)\">w</button><button id=p onclick='print()'>p</button><a id=m href='mailto:a@example.invalid'>m</a><p id=o></p>") });
    try {
      const url = `http://127.0.0.1:${s.port}/`;
      // Nothing is copied until it is certain that the page cannot reach the real one.
      const safe = await run(url, [{ type: "waitForFunction", expression: "!!window.__ghostClipboard && /copy\\(false\\)/.test(Document.prototype.execCommand) && !/native code/.test(Clipboard.prototype.writeText)", timeoutMs: 1000 }]);
      assert.ok(safe.ok, why(safe));
      const r = await run(url, [
        { type: "eval", expression: "i.focus();i.select();1" }, { type: "press", key: "Control+c" }, { type: "expectClipboard", text: "gold 77", exact: true },
        { type: "eval", expression: "t.focus();1" }, { type: "press", key: "Control+v" }, { type: "waitForFunction", expression: "t.value==='gold 77'" },
        { type: "click", selector: "#w" }, { type: "waitForText", selector: "#o", text: "via api" },
        { type: "click", selector: "#p" }, { type: "click", selector: "#m" }]);
      assert.ok(r.ok, why(r));
      assert.deepEqual(r.heldBack.map((e) => e.type), ["print", "external-link"]);
    } finally { s.close(); }
  });

  await test("surroundings: uploads, dark mode, time zone, place and a made-up camera", async () => {
    const s = await serve({ "/": page("<input id=f type=file onchange=\"f.files[0].text().then(t=>o.textContent=t)\"><p id=o></p><p id=g></p>") });
    const file = path.join(tmp, "up.txt");
    fs.writeFileSync(file, "uploaded!");
    try {
      const r = await run(`http://127.0.0.1:${s.port}/`, [
        { type: "upload", selector: "#f", files: [file] }, { type: "waitForText", selector: "#o", text: "uploaded!" },
        { type: "emulate", colorScheme: "dark", reducedMotion: true, timezone: "Asia/Tokyo", locale: "de-DE", geolocation: { latitude: 50.5, longitude: 14.4 } },
        { type: "waitForFunction", expression: "matchMedia('(prefers-color-scheme: dark)').matches && matchMedia('(prefers-reduced-motion: reduce)').matches && new Date(0).getHours()===9 && (1.5).toLocaleString()==='1,5'", timeoutMs: 1500 },
        { type: "eval", expression: "navigator.geolocation.getCurrentPosition(p=>g.textContent=p.coords.latitude,e=>g.textContent=e.message);1" }, { type: "waitForText", selector: "#g", text: "50.5", timeoutMs: 4000 },
        { type: "eval", expression: "navigator.mediaDevices.getUserMedia({video:true,audio:true}).then(m=>window.cam=m.getTracks().map(t=>t.label).join());1" }, { type: "waitForFunction", expression: "/fake/i.test(window.cam)", timeoutMs: 20000 }]);
      assert.ok(r.ok, why(r));
      const bad = await run(`http://127.0.0.1:${s.port}/`, [{ type: "upload", selector: "#f", files: ["nope.txt"] }]);
      assert.ok(!bad.ok);
    } finally { s.close(); }
  });
}
