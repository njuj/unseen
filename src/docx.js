// Hidden text in Word documents: runs marked hidden (w:vanish), white text, and text too small to see,
// set directly or through a style. A .docx is a ZIP of XML; this reads it without dependencies, with
// the deflate step passed in (zlib in Node, DecompressionStream in the browser).

import { inflateBounded, LIMITS } from "./limits.js";

const td = new TextDecoder("utf-8");

/**
 * { name: Uint8Array } for the entries we want, from a ZIP's central directory. Every offset, size and count
 * is checked against the file: a damaged or forged entry is skipped and noted in limits (the entries after
 * it are still read), two names for the same bytes are read once, and nothing inflates past LIMITS.
 */
export async function readZip(bytes, inflateRaw, want = () => true, limits = []) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;
  let eocd = -1;
  for (let i = len - 22; i >= Math.max(0, len - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a ZIP file (no end-of-central-directory record)");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = {}, seen = new Set();
  let budget = LIMITS.inflateTotal;
  for (let n = 0; n < count; n++) {
    if (p + 46 > len || v.getUint32(p, true) !== 0x02014b50) {
      if (n === 0) throw new Error("corrupt ZIP central directory");
      limits.push(`ZIP central directory ends after ${n} of ${count} entries (damaged or forged)`);
      break;
    }
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true), extraLen = v.getUint16(p + 30, true), commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = td.decode(bytes.subarray(p + 46, Math.min(len, p + 46 + nameLen)));
    p += 46 + nameLen + extraLen + commentLen;
    if (!want(name)) continue;
    if (local + 30 > len || v.getUint32(local, true) !== 0x04034b50) { limits.push(`${name}: points outside the file, skipped`); continue; }
    if (seen.has(local)) { limits.push(`${name}: shares its data with another entry (forged), read once`); continue; }
    seen.add(local);
    const dataStart = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const data = bytes.subarray(dataStart, dataStart + size);
    if (method === 0) out[name] = data;
    else if (method === 8) {
      const max = Math.min(LIMITS.inflate, budget);
      if (max <= 0) { limits.push(`${name}: more than ${LIMITS.inflateTotal / 1048576} MB decompressed for this file, not checked`); continue; }
      try { out[name] = await inflateBounded(inflateRaw, data, max); } catch (e) {
        if (e.code !== "ERR_BUFFER_TOO_LARGE") throw e;
        limits.push(`${name}: ${e.message} (a decompression bomb?), not checked`);
        continue;
      }
    } else throw new Error(`unsupported ZIP compression method ${method} in ${name}`);
    budget -= out[name].length;
  }
  return out;
}

const XML_ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export function xmlText(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] !== "#") return XML_ENT[e];
    const cp = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;   // &#x110000; is not a character: keep it as written
  });
}

const on = (xml, tag) => {
  const m = new RegExp(`<w:${tag}(?:\\s+w:val="([^"]*)")?\\s*/>`).exec(xml);
  return Boolean(m) && !/^(0|false|off)$/i.test(m[1] || "");
};

/** Why a run's (or style's) properties hide it, or null. */
function runReason(rPr) {
  if (!rPr) return null;
  if (on(rPr, "vanish") || on(rPr, "specVanish") || on(rPr, "webHidden")) return "hidden font option (w:vanish)";
  const color = /<w:color\s+w:val="([0-9A-Fa-f]{6})"/.exec(rPr);
  const shade = /<w:shd\b[^>]*w:fill="([0-9A-Fa-f]{6})"/.exec(rPr);
  const light = (hex) => hex && [0, 2, 4].every((i) => parseInt(hex.slice(i, i + 2), 16) >= 0xf0);
  if (color && light(color[1]) && !(shade && !light(shade[1]))) return `white text (#${color[1].toUpperCase()})`;
  if (color && shade && color[1].toLowerCase() === shade[1].toLowerCase()) return "text colour equals its shading";
  const size = /<w:sz\s+w:val="(\d+)"/.exec(rPr);
  if (size && parseInt(size[1], 10) <= 4) return `${parseInt(size[1], 10) / 2}pt text`;
  return null;
}

function hiddenStyles(stylesXml) {
  const out = new Map();
  for (const m of (stylesXml || "").matchAll(/<w:style\b[^<>]*w:styleId="([^"<>]+)"[^<>]*>([\s\S]*?)(?:<\/w:style>|$)/g)) {
    const rPr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(m[2]);
    const reason = runReason(rPr && rPr[1]);
    if (reason) out.set(m[1], reason);
  }
  return out;
}

/**
 * Text of a WordprocessingML part, and its hidden stretches.
 * Returns { text, visible, hidden: [{ text, reason, paragraph }] } with consecutive hidden runs merged;
 * visible is the text a reader of the document actually sees.
 */
export function wordPart(xml, styles = new Map()) {
  const hidden = [];
  let text = "", visible = "", paragraph = 0, cur = null;
  for (const p of xml.matchAll(/<w:p\b[^<>]*?(?:\/>|>([\s\S]*?)(?:<\/w:p>|$))/g)) {
    paragraph++;
    cur = null;                                          // hidden stretches never span paragraphs
    const pStyle = /<w:pStyle\s+w:val="([^"]+)"/.exec(p[1] || "");
    const pReason = pStyle && styles.get(pStyle[1]);
    for (const r of (p[1] || "").matchAll(/<w:r\b[^<>]*>([\s\S]*?)(?:<\/w:r>|$)/g)) {
      const rPr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(r[1]);
      const rStyle = rPr && /<w:rStyle\s+w:val="([^"]+)"/.exec(rPr[1]);
      const reason = runReason(rPr && rPr[1]) || (rStyle && styles.get(rStyle[1])) || pReason ||
        (r[1].includes("<w:delText") ? "deleted text still in the file (tracked changes)" : null);
      let t = "";
      for (const tm of r[1].matchAll(/<w:(t|delText)(?:\s[^<>]*)?>([^<]*)|<w:(tab|br)\b[^<>]*\/>/g)) {
        t += tm[3] ? (tm[3] === "tab" ? "\t" : "\n") : xmlText(tm[2]);
      }
      if (!t) continue;
      text += t;
      if (reason) {
        if (cur && cur.reason === reason) cur.text += t;
        else { cur = { text: t, reason, paragraph }; hidden.push(cur); }
      } else {
        visible += t;
        if (t.trim()) cur = null;
      }
    }
    text += "\n";
    visible += "\n";
  }
  return { text, visible, hidden: hidden.map((h) => ({ ...h, text: h.text.replace(/\s+/g, " ").trim() })).filter((h) => h.text) };
}

/** All text and hidden text of a .docx (body, headers, footers, footnotes, comments). */
export async function readDocx(bytes, inflateRaw) {
  const limits = [];
  const parts = await readZip(bytes, inflateRaw, (n) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments|styles)\.xml$/.test(n), limits);
  // a body dropped at a limit is reported as not checked, not refused as "not a Word document"
  if (!parts["word/document.xml"] && !limits.some((l) => l.startsWith("word/document.xml"))) throw new Error("not a Word document (no word/document.xml)");
  const styles = hiddenStyles(parts["word/styles.xml"] ? td.decode(parts["word/styles.xml"]) : "");
  const order = Object.keys(parts).filter((n) => n !== "word/styles.xml")
    .sort((a, b) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a.localeCompare(b)));
  let text = "", visible = "";
  const hidden = [];
  for (const name of order) {
    const part = wordPart(td.decode(parts[name]), styles);
    text += part.text;
    visible += part.visible;
    for (const h of part.hidden) hidden.push({ ...h, part: name.replace(/^word\/|\.xml$/g, "") });
  }
  return { text, visible, hidden, limits };
}
