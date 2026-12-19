// Hidden text in PDF files: text drawn in invisible mode (Tr 3), in white or in the colour of the box
// behind it, too small to read, or outside the page. That is how prompts for AI reviewers and résumé
// screeners are hidden in PDFs. A small reader without dependencies: objects (also inside object
// streams), Flate streams (the inflate step is passed in: zlib in Node, DecompressionStream in the
// browser), ToUnicode maps, and the content stream with the graphics state that decides what is seen.

import { inflateBounded, LIMITS } from "./limits.js";

const latin1 = (b) => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return s;
};

const WS = "\0\t\n\f\r ";
const DELIM = "()<>[]{}/%";

// Reads s[i..end): an object never runs past its own end, so a file of unclosed arrays costs one pass.
// Arrays and dictionaries nested deeper than LIMITS.pdfDepth are read as operators (no recursion past it).
class Parser {
  constructor(s, i = 0, end = s.length) { this.s = s; this.i = i; this.e = end; this.d = 0; }

  ws() {
    const s = this.s;
    for (;;) {
      while (this.i < this.e && WS.includes(s[this.i])) this.i++;
      if (this.i >= this.e || s[this.i] !== "%") return;
      while (this.i < this.e && s[this.i] !== "\n" && s[this.i] !== "\r") this.i++;
    }
  }

  word() {
    const s = this.s, start = this.i;
    while (this.i < this.e && !WS.includes(s[this.i]) && !DELIM.includes(s[this.i])) this.i++;
    return s.slice(start, this.i);
  }

  literal() {                                     // after "("
    const s = this.s;
    let out = "", depth = 1;
    while (this.i < this.e) {
      const c = s[this.i++];
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return out;
      else if (c === "\\") {
        const e = s[this.i++];
        const map = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
        if (e in map) out += map[e];
        else if (e >= "0" && e <= "7") {
          let oct = e;
          while (oct.length < 3 && s[this.i] >= "0" && s[this.i] <= "7") oct += s[this.i++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else if (e === "\r") { if (s[this.i] === "\n") this.i++; }
        else if (e !== "\n") out += e;
        continue;
      }
      out += c;
    }
    return out;
  }

  /** The next token or object. Names are "/Name", strings { s }, references { ref }, operators { op }. */
  value(refs = true) {
    this.ws();
    if (this.i >= this.e) return undefined;
    const s = this.s, c = s[this.i];
    if ((c === "[" || c === "<") && this.d >= LIMITS.pdfDepth) { this.i++; return { op: c }; }
    if (c === "/") { this.i++; return "/" + this.word().replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))); }
    if (c === "(") { this.i++; return { s: this.literal() }; }
    if (c === "<" && s[this.i + 1] === "<") {
      this.i += 2;
      this.d++;
      const d = Object.create(null);
      for (;;) {
        this.ws();
        if (s.startsWith(">>", this.i) || this.i >= this.e) { this.i += 2; break; }
        const k = this.value(refs);
        if (typeof k !== "string") break;             // malformed: give back what was read
        d[k.slice(1)] = this.value(refs);
      }
      this.d--;
      return d;
    }
    if (c === "<") {
      let end = s.indexOf(">", this.i);
      if (end < 0 || end >= this.e) end = this.e;
      let hex = s.slice(this.i + 1, end).replace(/[^0-9a-fA-F]/g, "");
      this.i = end + 1;
      if (hex.length % 2) hex += "0";
      let out = "";
      for (let k = 0; k < hex.length; k += 2) out += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
      return { s: out, hex: true };
    }
    if (c === "[") {
      this.i++;
      this.d++;
      const a = [];
      for (;;) {
        this.ws();
        if (s[this.i] === "]" || this.i >= this.e) { this.i++; break; }
        a.push(this.value(refs));
      }
      this.d--;
      return a;
    }
    if (c === "]" || c === ">" || c === ")" || c === "{" || c === "}") { this.i++; return { op: c }; }
    const w = this.word();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
      const n = parseFloat(w);
      if (refs && /^\d+$/.test(w)) {                 // "12 0 R"
        const save = this.i;
        this.ws();
        const g = this.word();
        this.ws();
        if (/^\d+$/.test(g) && this.s[this.i] === "R" && !/[^\s\]>/]/.test(this.s[this.i + 1] || " ")) { this.i++; return { ref: n }; }
        this.i = save;
      }
      return n;
    }
    if (w === "true") return true;
    if (w === "false") return false;
    if (w === "null") return null;
    if (!w) { this.i++; return { op: c }; }
    return { op: w };
  }
}

// ── the file: objects and streams ─────────────────────────────────────────────

/** Every index of word in s, in order (one pass). */
function positions(s, word) {
  const out = [];
  for (let k = s.indexOf(word); k >= 0; k = s.indexOf(word, k + word.length)) out.push(k);
  return out;
}

/** The first of the sorted positions at or after from, or -1. */
function nextAt(list, from) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < from) lo = mid + 1; else hi = mid; }
  return lo < list.length ? list[lo] : -1;
}

function note(ctx, msg) {
  ctx.limits.add(msg);
}

async function readObjects(bytes, s, ctx) {
  const objs = new Map();
  ctx.objs = objs;
  const endobjs = positions(s, "endobj"), endstreams = positions(s, "endstream");
  const headers = [...s.matchAll(/(?<![\d])(\d+)\s+(\d+)\s+obj\b/g)];
  for (const [h, m] of headers.entries()) {
    // an object ends at its endobj, or where the next object starts when endobj is missing
    const start = m.index + m[0].length, close = nextAt(endobjs, start), next = headers[h + 1]?.index ?? s.length;
    const p = new Parser(s, start, close < 0 ? next : Math.min(close, next));
    let value;
    try { value = p.value(); } catch { continue; }
    p.ws();
    let stream = null;
    if (s.startsWith("stream", p.i)) {
      let start = p.i + 6;
      if (s[start] === "\r") start++;
      if (s[start] === "\n") start++;
      const len = value && typeof value.Length === "number" ? value.Length : -1;
      let end = len >= 0 && /^\s*endstream/.test(s.slice(start + len, start + len + 20)) ? start + len : nextAt(endstreams, start);
      if (end < 0) end = s.length;
      if (len < 0) while (end > start && (s[end - 1] === "\n" || s[end - 1] === "\r")) end--;
      stream = bytes.subarray(start, end);
    }
    objs.set(Number(m[1]), { value, stream });       // a later definition (incremental update) wins
  }
  for (const [, o] of [...objs]) {                     // objects packed in object streams
    if (!o.stream || !o.value || o.value.Type !== "/ObjStm") continue;
    const data = await decodeStream(o, ctx);
    if (!data) continue;
    const t = latin1(data);
    const first = typeof o.value.First === "number" ? o.value.First : 0;
    const p = new Parser(t, 0, Math.min(first || t.length, t.length));
    const pairs = [];
    for (let k = 0; k < (typeof o.value.N === "number" ? o.value.N : 0); k++) {   // a forged N stops where the numbers do
      const num = p.value(false), off = p.value(false);
      if (num === undefined || off === undefined) break;
      if (typeof num === "number" && typeof off === "number" && off >= 0) pairs.push([num, first + off]);
    }
    const starts = pairs.map(([, at]) => at).sort((a, b) => a - b);
    for (const [num, at] of pairs) {
      // shortcut: compressed objects never replace direct ones; exact only with the xref table, rarely matters
      if (objs.has(num)) continue;
      const next = nextAt(starts, at + 1);            // an object ends where the next one starts
      try { objs.set(num, { value: new Parser(t, at, next < 0 ? t.length : next).value(), stream: null }); } catch { /* skip */ }
    }
  }
  return objs;
}

const get = (objs, v, depth = 0) => (v && typeof v === "object" && "ref" in v && depth < 20 ? get(objs, objs.get(v.ref)?.value, depth + 1) : v);

/** A stream's bytes after its filters, or null (filters we do not read, damage, or a limit: noted). */
async function decodeStream(o, ctx) {
  const objs = ctx.objs;
  let filters = get(objs, o.value.Filter);
  filters = filters === undefined || filters === null ? [] : Array.isArray(filters) ? filters.map((f) => get(objs, f)) : [filters];
  let parms = get(objs, o.value.DecodeParms);
  if (Array.isArray(parms)) parms = get(objs, parms[0]);
  let data = o.stream;
  for (const f of filters) {
    if (f !== "/FlateDecode" && f !== "/Fl") return null;   // images and rare filters: no text in them for us
    const max = Math.min(LIMITS.inflate, ctx.left);
    if (max <= 0) { note(ctx, `more than ${LIMITS.inflateTotal / 1048576} MB of streams: the rest were not decompressed`); return null; }
    try { data = await inflateBounded(ctx.inflate, data, max); } catch (e) {
      if (e.code === "ERR_BUFFER_TOO_LARGE") note(ctx, `a stream ${e.message} (a decompression bomb?): not checked`);
      return null;
    }
    ctx.left -= data.length;
  }
  if (parms && get(objs, parms.Predictor) > 1) return null;   // only xref streams use predictors; we never need them
  return data;
}

// ── fonts: bytes → text ───────────────────────────────────────────────────────

const WIN = { 0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰", 0x8a: "Š",
  0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜",
  0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ" };
// shortcut: a few glyph names instead of the whole Adobe Glyph List; upgrade if real files show "" gaps
const GLYPH = { space: " ", period: ".", comma: ",", colon: ":", semicolon: ";", hyphen: "-", exclam: "!", question: "?",
  quoteright: "’", quoteleft: "‘", quotesingle: "'", quotedbl: '"', parenleft: "(", parenright: ")", slash: "/",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  fi: "fi", fl: "fl", endash: "–", emdash: "—", bullet: "•", at: "@", ampersand: "&", percent: "%", underscore: "_" };

function utf16be(b) {
  let out = "";
  for (let k = 0; k + 1 < b.length; k += 2) out += String.fromCharCode((b.charCodeAt(k) << 8) | b.charCodeAt(k + 1));
  return out;
}

function parseCMap(text, ctx) {
  const map = new Map();
  let width = 1;
  const cs = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(text);
  if (cs) width = Math.max(1, Math.ceil(cs[1].length / 2));
  const hexBytes = (h) => { let o = ""; for (let k = 0; k < h.length; k += 2) o += String.fromCharCode(parseInt(h.slice(k, k + 2).padEnd(2, "0"), 16)); return o; };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(m[1], 16), utf16be(hexBytes(m[2])));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16), hi = Math.min(parseInt(m[2], 16), lo + 0xffff);
      if (m[3][0] === "[") {
        const items = [...m[3].matchAll(/<([0-9a-fA-F]*)>/g)];
        for (let c = lo; c <= hi && c - lo < items.length; c++) map.set(c, utf16be(hexBytes(items[c - lo][1])));
      } else {
        const base = utf16be(hexBytes(m[3].slice(1, -1)));
        const last = base.charCodeAt(base.length - 1);
        if ((ctx.cells -= hi - lo + 1) < 0) { note(ctx, "font maps larger than the cell limit: some glyphs left unmapped"); return { map, width }; }
        for (let c = lo; c <= hi; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(last + (c - lo)));
      }
    }
  }
  return { map, width };
}

async function fontOf(dict, ctx) {
  const { objs, fonts: cache } = ctx;
  if (!dict) return NOFONT;
  if (cache.has(dict)) return cache.get(dict);
  let cmap = null;
  const tu = dict.ToUnicode;
  if (tu && "ref" in tu && objs.get(tu.ref)?.stream) {
    const data = await decodeStream(objs.get(tu.ref), ctx);
    if (data) cmap = parseCMap(latin1(data), ctx);
  }
  const composite = dict.Subtype === "/Type0";
  const diffs = new Map();
  const enc = get(objs, dict.Encoding);
  if (enc && typeof enc === "object" && Array.isArray(get(objs, enc.Differences))) {
    let code = 0;
    for (const d of get(objs, enc.Differences)) {
      if (typeof d === "number") code = d;
      else if (typeof d === "string") {
        const g = d.slice(1);
        const ch = GLYPH[g] ?? (g.length === 1 ? g : /^uni([0-9A-F]{4})$/.exec(g) ? String.fromCharCode(parseInt(g.slice(3), 16)) : null);
        if (ch !== null) diffs.set(code, ch);
        code++;
      }
    }
  }
  // glyph widths (1/1000 of the font size) move the text position, which places the next text exactly
  const widths = new Map();
  let dw = 1000, scale = 1;
  if (composite) {
    const desc = get(objs, (get(objs, dict.DescendantFonts) || [])[0]) || {};
    if (typeof get(objs, desc.DW) === "number") dw = get(objs, desc.DW);
    const w = get(objs, desc.W) || [];
    for (let k = 0; k + 1 < w.length;) {
      const first = get(objs, w[k]), next = get(objs, w[k + 1]);
      if (Array.isArray(next)) { next.forEach((v, j) => widths.set(first + j, get(objs, v))); k += 2; }
      else {
        const v = get(objs, w[k + 2]), n = Math.min(next - first + 1, 65536);
        if (n > 0 && (ctx.cells -= n) < 0) { note(ctx, "font widths larger than the cell limit: text positions approximate"); break; }
        for (let c = first; c <= next && c - first < 65536; c++) widths.set(c, v);
        k += 3;
      }
    }
  } else {
    const first = get(objs, dict.FirstChar) || 0;
    (get(objs, dict.Widths) || []).forEach((v, j) => widths.set(first + j, get(objs, v)));
    const fd = get(objs, dict.FontDescriptor);
    dw = (fd && get(objs, fd.MissingWidth)) || (widths.size ? 0 : 500);   // standard 14 fonts: about 500
    const fm = get(objs, dict.FontMatrix);
    if (dict.Subtype === "/Type3" && Array.isArray(fm)) scale = fm[0] * 1000;
  }
  const width = !composite ? 1 : cmap ? cmap.width : 2;          // simple fonts are one byte per glyph, whatever the map says
  const font = {
    width,
    decode(str) {
      let text = "", adv = 0, n = 0, spaces = 0;
      for (let k = 0; k + width <= str.length; k += width) {
        let code = 0;
        for (let j = 0; j < width; j++) code = (code << 8) | str.charCodeAt(k + j);
        n++;
        adv += (widths.get(code) ?? dw) * scale / 1000;
        if (width === 1 && code === 32) spaces++;
        const m = cmap ? cmap.map.get(code) : undefined;
        if (m !== undefined) text += m;
        else if (width === 1) text += diffs.get(code) ?? WIN[code] ?? (code >= 0x20 ? String.fromCharCode(code) : "");
      }
      return { text, adv, n, spaces };
    },
  };
  cache.set(dict, font);
  return font;
}

const NOFONT = { width: 1, decode: (str) => ({ text: "", adv: str.length * 0.5, n: str.length, spaces: 0 }) };

// ── the page: what is drawn, where, in which colour ──────────────────────────

const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
const ID = [1, 0, 0, 1, 0, 0];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const light = (c) => c && c.every((v) => v >= 0.94);
const near = (a, b) => a && b && a.every((v, k) => Math.abs(v - b[k]) < 0.06);
const rgb = (nums) => nums.length === 1 ? [nums[0], nums[0], nums[0]] : nums.length === 3 ? nums
  : nums.length === 4 ? [0, 1, 2].map((k) => (1 - nums[k]) * (1 - nums[3])) : null;
const fmt = (c) => "#" + c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("").toUpperCase();

const quad = (m, x, y, w, h) => [...apply(m, x, y), ...apply(m, x + w, y), ...apply(m, x + w, y + h), ...apply(m, x, y + h)];

/** A painted area: its outlines as polygons (curves flattened) and the fill rule, so rings and borders have holes. */
function area(polys, evenOdd, extra) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let n = 0;
  for (const pl of polys) for (let k = 0; k < pl.length; k += 2, n++) {
    box[0] = Math.min(box[0], pl[k]); box[1] = Math.min(box[1], pl[k + 1]);
    box[2] = Math.max(box[2], pl[k]); box[3] = Math.max(box[3], pl[k + 1]);
  }
  return { polys, evenOdd, box, n, ...extra };
}

function inside(f, x, y) {
  if (x < f.box[0] || x > f.box[2] || y < f.box[1] || y > f.box[3]) return false;
  let wind = 0, cross = 0;
  for (const pl of f.polys) {
    const n = pl.length / 2;
    for (let k = 0; k < n; k++) {
      const ax = pl[2 * k], ay = pl[2 * k + 1], bx = pl[(2 * k + 2) % pl.length], by = pl[(2 * k + 3) % pl.length];
      if ((ay <= y) !== (by <= y)) {
        const xi = ax + (y - ay) / (by - ay) * (bx - ax);
        if (xi > x) { cross++; wind += by > ay ? 1 : -1; }
      }
    }
  }
  return f.evenOdd ? cross % 2 === 1 : wind !== 0;
}

const bezier = (p0, p1, p2, p3, out) => {
  for (let s = 1; s <= 8; s++) {
    const u = s / 8, v = 1 - u;
    out.push(v * v * v * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * p3[0],
      v * v * v * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * p3[1]);
  }
};

async function runContent(data, resources, page, ctx, ctm0, depth, clips0 = []) {
  const { objs } = ctx;
  if ((ctx.content -= data.length) < 0) { note(ctx, `more than ${LIMITS.pdfContent / 1048576} MB of page content (a stream drawn again and again?): the rest was not read`); return; }
  const res = get(objs, resources) || {};
  const fontDict = get(objs, res.Font) || {};
  const xobjects = get(objs, res.XObject) || {};
  const extg = get(objs, res.ExtGState) || {};
  const p = new Parser(latin1(data));
  let gs = { ctm: ctm0, clips: clips0, fill: [0, 0, 0], ca: 1, tr: 0, font: NOFONT, size: 0, tl: 0, tc: 0, tw: 0, th: 1 };
  const stack = [];
  let tm = ID, tlm = ID, paths = [], pathPts = 0, cur = null, clipping = false, ops = [];

  const show = (str) => {
    const { text, adv, n, spaces } = gs.font.decode(str);
    const m = mul(tm, gs.ctm);
    tm = mul([1, 0, 0, 1, (adv * gs.size + gs.tc * n + (gs.font.width === 1 ? gs.tw * spaces : 0)) * gs.th, 0], tm);
    if (!text) return;
    const [x, y] = apply(m, 0, 0);
    const end = apply(mul(tm, gs.ctm), 0, 0);
    const size = Math.abs(gs.size) * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    const len = Math.hypot(m[0], m[1]) || 1, ux = m[0] / len, uy = m[1] / len;
    // the middle of the glyphs: half way along, a third of the size up
    const cx = (x + end[0]) / 2 - uy * size * 0.33, cy = (y + end[1]) / 2 + ux * size * 0.33;
    // every fill looked at and every clip tested costs its points: a page of 100,000 boxes cannot cost 10^10 tests
    const geo = ctx.geo > 0;
    if (!geo) note(ctx, "too many shapes behind the text: colour and clip checks stopped");
    const test = (f) => { ctx.geo -= 1 + f.n; return inside(f, cx, cy); };
    const seen = (f) => test(f) && f.clips.every(test);
    const [x0, y0, x1, y1] = page.box;
    const slack = Math.max(x1 - x0, y1 - y0) * 0.05;
    let reason = null;
    if (gs.tr === 3 || gs.tr === 7) reason = page.image ? "ocr" : "invisible text (render mode 3)";
    else if (x < x0 - slack || x > x1 + slack || y < y0 - slack || y > y1 + slack) reason = "placed outside the page";
    else if (size > 0 && size < 1.5) reason = `${+size.toFixed(2)}pt text`;
    else if (gs.ca < 0.1) reason = `transparent text (opacity ${+gs.ca.toFixed(2)})`;
    else if (geo && !gs.clips.every(test)) reason = "clipped out of view";
    else if (geo && (gs.tr === 0 || gs.tr === 2 || gs.tr === 4 || gs.tr === 6)) {
      let under;                                      // the topmost solid fill under the text; a faint tint is not a backdrop
      for (let k = page.fills.length - 1; k >= 0 && ctx.geo > 0; k--) if (page.fills[k].alpha >= 0.5 && seen(page.fills[k])) { under = page.fills[k]; break; }
      if (under && under.image) reason = null;
      else if (under && near(gs.fill, under.color)) {
        reason = gs.fill.every((v) => v >= 0.99) ? "white text (#FFFFFF)" : `text in the colour of the box behind it (${fmt(gs.fill)})`;
      } else if (!under && light(gs.fill) && ctx.geo > 0) reason = `white text (${fmt(gs.fill)})`;   // budget gone: unknown, not white
    }
    // a space or a line break from where the previous text ended, measured along the line's direction
    let sep = "";
    const last = page.last;
    if (last) {
      const along = (x - last.x) * ux + (y - last.y) * uy, across = -(x - last.x) * uy + (y - last.y) * ux;
      const em = Math.max(size, last.size, 1);
      if (Math.abs(across) > em * 0.6) sep = "\n";
      else if (along > em * 0.15 || along < -em) sep = " ";
      if (/^\s/.test(text) || /\s$/.test(last.text)) sep = sep === "\n" ? sep : "";
    }
    page.last = { x: end[0], y: end[1], size, text };
    page.runs.push({ text: sep + text, reason: reason === "ocr" ? null : reason });
  };

  for (;;) {
    if (--ctx.ops < 0) { note(ctx, `more than ${LIMITS.pdfOps / 1e6} million content operators: the rest of the document was not read`); break; }
    const t = p.value(false);
    if (t === undefined) break;
    if (!t || typeof t !== "object" || !("op" in t)) {
      ops.push(t);
      if (ops.length > 64) ops = ops.slice(-32);      // no operator takes more: junk between operators stays small
      continue;
    }
    const op = t.op, a = ops;
    ops = [];
    switch (op) {
      case "q": if (stack.length < 1000) { stack.push(gs); gs = { ...gs }; } else note(ctx, "graphics states nested deeper than 1000"); break;
      case "Q": if (stack.length) gs = stack.pop(); break;
      case "cm": if (a.length === 6) gs.ctm = mul(a, gs.ctm); break;
      case "gs": {
        const eg = get(objs, extg[String(a[0]).slice(1)]);
        if (eg && typeof get(objs, eg.ca) === "number") gs.ca = get(objs, eg.ca);
        break;
      }
      case "g": case "rg": case "k": gs.fill = rgb(a); break;
      case "sc": case "scn": gs.fill = a.every((v) => typeof v === "number") ? rgb(a) : null; break;
      case "cs": gs.fill = a[0] === "/Pattern" ? null : [0, 0, 0]; break;
      // paths, in page space; curves become 8 straight segments each
      case "re": if (a.length === 4 && (pathPts += 4) < 1e5) { paths.push(quad(gs.ctm, ...a)); cur = null; } break;
      case "m": if (a.length >= 2 && ++pathPts < 1e5) { cur = apply(gs.ctm, a[0], a[1]); paths.push(cur); } break;
      case "l": if (cur && a.length >= 2 && ++pathPts < 1e5) cur.push(...apply(gs.ctm, a[0], a[1])); break;
      case "c": case "v": case "y":
        if (cur && a.length >= 4 && (pathPts += 8) < 1e5) {
          const p0 = cur.slice(-2), q = [];
          for (let k = 0; k + 1 < a.length; k += 2) q.push(apply(gs.ctm, a[k], a[k + 1]));
          if (op === "c" && q.length === 3) bezier(p0, q[0], q[1], q[2], cur);
          else if (op === "v" && q.length === 2) bezier(p0, p0, q[0], q[1], cur);
          else if (op === "y" && q.length === 2) bezier(p0, q[0], q[1], q[1], cur);
        }
        break;
      case "W": case "W*": clipping = op; break;
      case "f": case "F": case "f*": case "B": case "B*": case "b": case "b*": case "n": case "S": case "s":
        if (pathPts >= 1e5) note(ctx, "a path with more than 100,000 points was left out of the colour checks");
        else if (paths.length && op !== "n" && op !== "S" && op !== "s") page.fills.push(area(paths, op.endsWith("*"), { color: gs.fill, alpha: gs.ca, clips: gs.clips }));
        if (clipping && paths.length && pathPts < 1e5) {     // painting stays inside it
          if (gs.clips.length < 64) gs.clips = [...gs.clips, area(paths, clipping === "W*")];
          else note(ctx, "more than 64 nested clipping paths: the inner ones were ignored");
        }
        paths = []; pathPts = 0; cur = null; clipping = false;
        break;
      case "sh": {                                        // a gradient: some colour, not white
        const [x0, y0, x1, y1] = page.box;
        page.fills.push(area([[x0, y0, x1, y0, x1, y1, x0, y1]], false, { image: true, alpha: gs.ca, clips: gs.clips }));
        break;
      }
      case "BT": tm = tlm = ID; break;
      case "Tf": gs.font = await fontOf(get(objs, fontDict[String(a[0]).slice(1)]), ctx); gs.size = a[1] || 0; break;
      case "Tr": gs.tr = a[0]; break;
      case "TL": gs.tl = a[0]; break;
      case "Tc": gs.tc = a[0] || 0; break;
      case "Tw": gs.tw = a[0] || 0; break;
      case "Tz": gs.th = (a[0] ?? 100) / 100; break;
      case "Td": case "TD":
        tlm = tm = mul([1, 0, 0, 1, a[0] || 0, a[1] || 0], tlm);
        if (op === "TD") gs.tl = -(a[1] || 0);
        break;
      case "Tm": if (a.length === 6) tlm = tm = a; break;
      case "T*": tlm = tm = mul([1, 0, 0, 1, 0, -gs.tl], tlm); break;
      case "Tj": if (a[0]?.s !== undefined) show(a[0].s); break;
      case "'": case '"': {
        if (op === '"') { gs.tw = a[0] || 0; gs.tc = a[1] || 0; }
        tlm = tm = mul([1, 0, 0, 1, 0, -gs.tl], tlm);
        const str = a[a.length - 1];
        if (str?.s !== undefined) show(str.s);
        break;
      }
      case "TJ":
        for (const el of Array.isArray(a[0]) ? a[0] : []) {
          if (typeof el === "number") tm = mul([1, 0, 0, 1, -el / 1000 * gs.size * gs.th, 0], tm);
          else if (el?.s !== undefined) show(el.s);
        }
        break;
      case "Do": {
        const ref = xobjects[String(a[0]).slice(1)];
        const xo = ref && "ref" in ref ? objs.get(ref.ref) : null;
        if (!xo || !xo.value) break;
        if (xo.value.Subtype === "/Image") {
          page.image = true;
          page.fills.push(area([quad(gs.ctm, 0, 0, 1, 1)], false, { image: true, alpha: gs.ca, clips: gs.clips }));
        } else if (xo.value.Subtype === "/Form" && depth < 6 && xo.stream && !ctx.active.has(xo)) {   // a form never draws itself
          const d = await decodeStream(xo, ctx);
          const mat = get(objs, xo.value.Matrix);
          const fm = Array.isArray(mat) && mat.length === 6 ? mul(mat, gs.ctm) : gs.ctm;
          const bb = get(objs, xo.value.BBox);
          const clips = Array.isArray(bb) && bb.length === 4 ? [...gs.clips, area([quad(fm, bb[0], bb[1], bb[2] - bb[0], bb[3] - bb[1])], false)] : gs.clips;
          ctx.active.add(xo);
          try { if (d) await runContent(d, xo.value.Resources || resources, page, ctx, fm, depth + 1, clips); } finally { ctx.active.delete(xo); }
        }
        break;
      }
      case "BI": {                                      // inline image: skip its binary data
        const id = p.s.indexOf("ID", p.i);
        const ei = /\sEI(?=\s|$)/g;                   // searched in place: no copy of the rest of the stream per image
        ei.lastIndex = id + 3;
        const m = id < 0 ? null : ei.exec(p.s);
        p.i = m ? m.index + 3 : p.s.length;
        page.image = true;
        break;
      }
      default: break;
    }
  }
}

function pageList(objs, ctx) {
  const root = [...objs.values()].find((o) => o.value && o.value.Type === "/Catalog");
  const out = [], seen = new Set();
  const walk = (node, depth) => {
    const n = get(objs, node);
    if (!n || typeof n !== "object" || depth > 32 || seen.has(n)) return;     // a page tree that loops is read once
    seen.add(n);
    if (out.length >= LIMITS.pdfPages) { note(ctx, `more than ${LIMITS.pdfPages} pages: only the first ${LIMITS.pdfPages} were read`); return; }
    if (n.Type === "/Page" || (!n.Kids && n.Contents)) out.push(n);
    else for (const kid of get(objs, n.Kids) || []) walk(kid, depth + 1);
  };
  if (root) walk(root.value.Pages, 0);
  if (!out.length) for (const [, o] of [...objs].sort((x, y) => x[0] - y[0])) if (o.value && o.value.Type === "/Page") out.push(o.value);
  return out;
}

function inherited(objs, page, key) {
  for (let n = page, d = 0; n && d < 32; n = get(objs, n.Parent), d++) if (n[key] !== undefined) return get(objs, n[key]);
  return undefined;
}

/**
 * All text of a PDF and the stretches a reader cannot see.
 * Returns { text, visible, hidden: [{ text, reason, page }], pages, unreadable } like readDocx.
 */
export async function readPdf(bytes, inflate) {
  const s = latin1(bytes);
  if (!s.slice(0, 1024).includes("%PDF-")) throw new Error("not a PDF file (no %PDF- header)");
  if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(s)) throw new Error("encrypted PDF: open it and save an unencrypted copy to scan it");
  const ctx = { objs: null, inflate, fonts: new Map(), active: new Set(), limits: new Set(),
    left: LIMITS.inflateTotal, ops: LIMITS.pdfOps, content: LIMITS.pdfContent, cells: LIMITS.pdfCells, geo: LIMITS.pdfGeometry };
  const objs = await readObjects(bytes, s, ctx);
  const pages = pageList(objs, ctx);
  let text = "", visible = "", unreadable = 0;
  const hidden = [];
  for (const [k, pg] of pages.entries()) {
    if (ctx.ops <= 0 || ctx.content <= 0) break;       // a budget is spent (noted): later pages would only cost copies
    const box = inherited(objs, pg, "MediaBox");
    const page = { box: Array.isArray(box) && box.length === 4 ? box.map(Number) : [0, 0, 612, 792], fills: [], runs: [], image: false, last: null };
    let contents = get(objs, pg.Contents);
    contents = Array.isArray(contents) ? contents : pg.Contents ? [pg.Contents] : [];
    const parts = [];
    for (const c of contents) {
      const o = c && "ref" in c ? objs.get(c.ref) : null;
      if (!o || !o.stream) continue;
      const d = await decodeStream(o, ctx);
      if (d) parts.push(d); else unreadable++;
    }
    const joined = new Uint8Array(parts.reduce((n, d) => n + d.length + 1, 0));
    let off = 0;
    for (const d of parts) { joined.set(d, off); joined[off + d.length] = 10; off += d.length + 1; }
    await runContent(joined, inherited(objs, pg, "Resources"), page, ctx, ID, 0);
    let cur = null;
    for (const r of page.runs) {
      text += r.text;
      if (r.reason) {
        if (cur && cur.reason === r.reason) cur.text += r.text;
        else { cur = { text: r.text, reason: r.reason, page: k + 1 }; hidden.push(cur); }
      } else {
        visible += r.text;
        if (r.text.trim()) cur = null;
      }
    }
    text += "\n\n";
    visible += "\n\n";
  }
  return { text, visible, pages: pages.length, unreadable, limits: [...ctx.limits],
    hidden: hidden.map((h) => ({ ...h, text: h.text.replace(/\s+/g, " ").trim() })).filter((h) => h.text) };
}
