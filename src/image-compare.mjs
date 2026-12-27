import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { ensureDir, sleep } from "./utils.mjs";

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Reads an 8-bit PNG (which is what every screenshot here is) into RGB pixels. */
export function readPng(file) {
  const b = fs.readFileSync(file);
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new Error(`${path.basename(file)} is not a PNG picture`);
  const width = b.readUInt32BE(16), height = b.readUInt32BE(20), depth = b[24], kind = b[25];
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[kind];
  if (depth !== 8 || !ch || b[28]) throw new Error(`${path.basename(file)} uses a PNG format that cannot be compared`);
  const parts = [];
  for (let o = 8; o + 8 <= b.length;) { const len = b.readUInt32BE(o); if (b.toString("latin1", o + 4, o + 8) === "IDAT") parts.push(b.subarray(o + 8, o + 8 + len)); o += len + 12; }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const stride = width * ch;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= ch ? px[y * stride + x - ch] : 0, up = y ? px[(y - 1) * stride + x] : 0, c = x >= ch && y ? px[(y - 1) * stride + x - ch] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = up; else if (f === 3) p = (a + up) >> 1;
      else if (f === 4) { const e = a + up - c, da = Math.abs(e - a), db = Math.abs(e - up), dc = Math.abs(e - c); p = da <= db && da <= dc ? a : db <= dc ? up : c; }
      px[y * stride + x] = (v + p) & 255;
    }
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, n = width * height; i < n; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = px[i * ch + (ch >= 3 ? k : 0)];
  return { width, height, rgb };
}

export function writePng(file, { width, height, rgb }) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (t, d) => { const o = Buffer.alloc(d.length + 12); o.writeUInt32BE(d.length, 0); o.write(t, 4, "latin1"); d.copy(o, 8); o.writeUInt32BE(crc(o.subarray(4, 8 + d.length)), 8 + d.length); return o; };
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/**
 * Compares a screenshot with an approved picture. The first run saves the picture; later runs fail when more than
 * maxDiff of it changed, and write a copy with the changed places in red. "ignore" lists [x, y, w, h] areas.
 */
export async function compareWithBaseline(result, action, retake, cwd = process.cwd()) {
  if (!action.baseline || !result.ok || !result.path) return result;
  // A click returns before the app has finished drawing its answer, and text cursors blink. So a picture is only
  // approved once it has stopped changing, and only called different if it stays different.
  const end = Date.now() + Number(action.settleMs ?? 3000);
  const saving = !fs.existsSync(path.resolve(cwd, String(action.baseline))) || action.updateBaseline || process.env.GHOST_TEST_UPDATE_BASELINES === "1";
  if (saving && retake) {
    for (let last = fs.readFileSync(result.path); Date.now() < end;) {
      await sleep(350);
      const next = await retake();
      if (!next.ok) return next;
      const now = fs.readFileSync(result.path);
      if (now.equals(last)) break;
      last = now;
    }
    return compareOnce(result, action, cwd);
  }
  for (;;) {
    const r = compareOnce(result, action, cwd);
    if (r.ok || !retake || !r.diffPath || Date.now() > end) return r;
    fs.rmSync(r.diffPath, { force: true });
    await sleep(200);
    const next = await retake();
    if (!next.ok) return next;
  }
}

function compareOnce(result, action, cwd) {
  const base = path.resolve(cwd, String(action.baseline));
  if (!fs.existsSync(base) || action.updateBaseline || process.env.GHOST_TEST_UPDATE_BASELINES === "1") {
    ensureDir(path.dirname(base));
    fs.copyFileSync(result.path, base);
    return { ...result, baseline: base, baselineSaved: true, note: "Saved as the approved picture. Look at it once: later runs only check that nothing changed." };
  }
  try {
    const a = readPng(base), b = readPng(result.path);
    if (a.width !== b.width || a.height !== b.height) return { ...result, ok: false, baseline: base, error: `The picture is ${b.width}x${b.height}, but the approved one is ${a.width}x${a.height}` };
    const skip = (action.ignore || []).map(([x, y, w, h]) => [x, y, x + w, y + h]);
    const out = Buffer.from(b.rgb.map((v) => 170 + v / 3));
    const tol = Number(action.tolerance ?? 24);
    let n = 0, box = null;
    for (let y = 0, i = 0; y < a.height; y++) {
      for (let x = 0; x < a.width; x++, i += 3) {
        if (Math.max(Math.abs(a.rgb[i] - b.rgb[i]), Math.abs(a.rgb[i + 1] - b.rgb[i + 1]), Math.abs(a.rgb[i + 2] - b.rgb[i + 2])) <= tol) continue;
        if (skip.some((s) => x >= s[0] && x < s[2] && y >= s[1] && y < s[3])) continue;
        n++; out[i] = 230; out[i + 1] = 0; out[i + 2] = 0;
        box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
      }
    }
    const share = n / (a.width * a.height), max = Number(action.maxDiff ?? 0.001);
    if (share <= max) return { ...result, baseline: base, changed: Number(share.toFixed(5)) };
    const diffPath = result.path.replace(/\.png$/i, "-diff.png");
    writePng(diffPath, { width: a.width, height: a.height, rgb: out });
    return { ...result, ok: false, baseline: base, changed: Number(share.toFixed(5)), changedArea: [box[0], box[1], box[2] - box[0] + 1, box[3] - box[1] + 1], diffPath, error: `${(share * 100).toFixed(2)}% of the picture changed (allowed ${(max * 100).toFixed(2)}%). See ${diffPath}. If the change is right, run again with GHOST_TEST_UPDATE_BASELINES=1` };
  } catch (err) {
    return { ...result, ok: false, baseline: base, error: err.message };
  }
}
