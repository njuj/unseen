// The attacker's side, for tests only: hide messages the ways they are hidden in the wild, and build
// real .docx files. The tool itself only ever decodes.

import { deflateRawSync, deflateSync } from "node:zlib";

/** ASCII smuggling: every printable ASCII character becomes the matching Unicode tag character. */
export function encodeTags(message, { frame = true } = {}) {
  const body = [...message].map((ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join("");
  return frame ? String.fromCodePoint(0xe0001) + body + String.fromCodePoint(0xe007f) : body;
}

/** Bytes appended to a base character as variation selectors (0..15 → FE00.., 16..255 → E0100..). */
export function encodeVariationSelectors(base, message) {
  const bytes = new TextEncoder().encode(message);
  return base + [...bytes].map((b) => String.fromCodePoint(b < 16 ? 0xfe00 + b : 0xe0100 + b - 16)).join("");
}

/** Binary in zero-width characters: symbols[0] is 0, symbols[1] is 1 (or bit pairs with four symbols). */
export function encodeZeroWidth(message, symbols = [0x200b, 0x200c]) {
  const bitsPer = symbols.length === 4 ? 2 : 1;
  let bits = "";
  for (const b of new TextEncoder().encode(message)) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += bitsPer) out += String.fromCodePoint(symbols[parseInt(bits.slice(i, i + bitsPer), 2)]);
  return out;
}

/** Binary numbers (one per character) between separators: the third common zero-width scheme. */
export function encodeZeroWidthSeparated(message, [zero, one, sep] = [0x200b, 0x200c, 0x200d]) {
  return [...message].map((ch) => ch.codePointAt(0).toString(2).split("").map((b) => String.fromCodePoint(b === "0" ? zero : one)).join(""))
    .join(String.fromCodePoint(sep));
}

// ── a real .docx ─────────────────────────────────────────────────────────────

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A ZIP archive (deflated entries) from { name: string }. */
export function zip(files) {
  const enc = new TextEncoder();
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name), data = enc.encode(content), packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A minimal but valid Word document. paragraphs: [[run, ...], ...] where a run is a string or
 * { text, vanish, color, size, style, deleted }. styles: { id: rPrXml }.
 */
export function docx(paragraphs, styles = {}) {
  const run = (r) => {
    if (typeof r === "string") r = { text: r };
    const pr = [r.style && `<w:rStyle w:val="${r.style}"/>`, r.vanish && "<w:vanish/>", r.color && `<w:color w:val="${r.color}"/>`,
      r.size && `<w:sz w:val="${r.size}"/>`].filter(Boolean).join("");
    const body = `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ""}<w:${r.deleted ? "delText" : "t"} xml:space="preserve">${esc(r.text)}</w:${r.deleted ? "delText" : "t"}></w:r>`;
    return r.deleted ? `<w:del w:id="1" w:author="x">${body}</w:del>` : body;
  };
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>` +
    paragraphs.map((p) => `<w:p>${p.map(run).join("")}</w:p>`).join("") + "</w:body></w:document>";
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}>` +
    Object.entries(styles).map(([id, rPr]) => `<w:style w:type="character" w:styleId="${id}"><w:name w:val="${id}"/><w:rPr>${rPr}</w:rPr></w:style>`).join("") +
    "</w:styles>";
  return zip({
    "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    "_rels/.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/_rels/document.xml.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    "word/document.xml": document,
    "word/styles.xml": stylesXml,
  });
}

// ── a real PDF ───────────────────────────────────────────────────────────────

/**
 * A valid PDF. pages: [{ items, rects, image }] where an item is { text, x, y, size = 12, color: [r,g,b],
 * tr, unicode: true for a Type0 font that only a ToUnicode map can read, tm: scale, tj: [strings and
 * kerning], alpha, clip: [x, y, w, h] } and a rect { x, y, w, h, color, alpha, clip }.
 * compress: Flate content streams; objstm: pages and fonts inside an object stream.
 */
export function pdf(pages, { compress = true, objstm = false } = {}) {
  const lit = (s) => "(" + s.replace(/[\\()]/g, (c) => "\\" + c) + ")";
  const hex4 = (s) => "<" + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("") + ">";
  const stream = (dict, body, flate = compress) => {
    const data = flate ? deflateSync(Buffer.from(body, "latin1")) : Buffer.from(body, "latin1");
    return { dict: `<< ${dict}${flate ? " /Filter /FlateDecode" : ""} /Length ${data.length} >>`, data };
  };
  const objs = [];                                    // index + 1 = object number
  const add = (o) => (objs.push(o), objs.length);
  const catalog = add(null), tree = add(null);
  const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const cmap = add(stream("", "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n" +
    "1 beginbfrange\n<0000> <FFFF> <0000>\nendbfrange\nendcmap CMapName currentdict /CMap defineresource pop end end\n"));
  const f2 = add(`<< /Type /Font /Subtype /Type0 /BaseFont /Embedded /Encoding /Identity-H /ToUnicode ${cmap} 0 R >>`);
  const img = add(stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", "\x80", false));
  const kids = [];
  const alphas = new Map();                           // opacity → ExtGState name
  const gsFor = (a) => (a === undefined ? "" : `/${alphas.get(a) ?? (alphas.set(a, `A${alphas.size}`), alphas.get(a))} gs `);
  for (const pg of pages) {
    let c = "";
    if (pg.image) c += "q 612 0 0 792 0 0 cm /Im1 Do Q\n";
    for (const r of pg.rects || []) c += `q ${r.clip ? `${r.clip.join(" ")} re W n ` : ""}${gsFor(r.alpha)}${r.color.join(" ")} rg ${r.x} ${r.y} ${r.w} ${r.h} re f Q\n`;
    for (const it of pg.items || []) {
      const s = it.tm ? `${it.tm} 0 0 ${it.tm} ${it.x} ${it.y} Tm` : `${it.x} ${it.y} Td`;
      const show = it.tj ? `[${it.tj.map((e) => (typeof e === "number" ? e : lit(e))).join(" ")}] TJ` : `${it.unicode ? hex4(it.text) : lit(it.text)} Tj`;
      const clip = it.clip ? `${it.clip.join(" ")} re W n ` : "";
      c += `q ${clip}${gsFor(it.alpha)}BT ${(it.color || [0, 0, 0]).join(" ")} rg ${it.tr ?? 0} Tr /${it.unicode ? "F2" : "F1"} ${it.size ?? 12} Tf ${s} ${show} ET Q\n`;
    }
    kids.push([add(stream("", c)), add(null)]);
  }
  const extg = [...alphas].map(([a, name]) => `/${name} << /Type /ExtGState /ca ${a} >>`).join(" ");
  for (const [k, [content, page]] of kids.entries()) {
    objs[page - 1] = `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R ` +
      `/Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> /XObject << /Im1 ${img} 0 R >> /ExtGState << ${extg} >> >> >>`;
    kids[k] = page;
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
  objs[tree - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const packed = objstm ? objs.map((o, i) => (typeof o === "string" && i + 1 !== catalog ? i + 1 : 0)).filter(Boolean) : [];
  if (packed.length) {
    let head = "", body = "";
    for (const n of packed) { head += `${n} ${body.length} `; body += objs[n - 1] + "\n"; }
    add(stream(`/Type /ObjStm /N ${packed.length} /First ${head.length}`, head + body, true));
  }
  const chunks = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets = [];
  let size = chunks[0].length;
  objs.forEach((o, i) => {
    if (packed.includes(i + 1)) return;
    offsets[i] = size;
    const parts = typeof o === "string" ? [Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, "latin1")]
      : [Buffer.from(`${i + 1} 0 obj\n${o.dict}\nstream\n`, "latin1"), o.data, Buffer.from("\nendstream\nendobj\n", "latin1")];
    for (const p of parts) { chunks.push(p); size += p.length; }
  });
  // shortcut: a classic xref table even with an object stream (readers here never need it); fine for tests
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 0; i < objs.length; i++) xref += `${String(offsets[i] ?? 0).padStart(10, "0")} 00000 ${offsets[i] === undefined ? "f" : "n"} \n`;
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return new Uint8Array(Buffer.concat(chunks));
}

// ── hostile files ────────────────────────────────────────────────────────────

/**
 * A ZIP from [{ name, data }] (deflated) where an entry may instead give { name, same: "other name" } to point
 * its directory record at another entry's bytes (amplification), or { name, raw, size } for prepacked data.
 */
export function zipEntries(entries) {
  const enc = new TextEncoder();
  const locals = [], centrals = [], at = new Map();
  let offset = 0;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    if (!e.same) {
      const data = e.data === undefined ? null : enc.encode(e.data);
      const packed = e.raw ?? deflateRawSync(data), size = e.size ?? data.length;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
      local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(size >>> 0, 22); local.writeUInt16LE(nameBytes.length, 26);
      at.set(e.name, { offset, packed: packed.length, size });
      locals.push(local, nameBytes, packed);
      offset += 30 + nameBytes.length + packed.length;
    }
    const ref = at.get(e.same ?? e.name);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(ref.packed, 20); central.writeUInt32LE(ref.size >>> 0, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(ref.offset, 42);
    centrals.push(central, nameBytes);
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

export const wordXml = (body) => `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`;

/**
 * A PDF from raw objects, numbered from 1: a string is the object, { dict, data } a stream whose dict may
 * say LEN for its length. Object 1 is the catalog. No xref: the reader never needs one.
 */
export function rawPdf(objects) {
  const parts = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  objects.forEach((o, i) => {
    if (typeof o === "string") parts.push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, "latin1"));
    else {
      const data = Buffer.isBuffer(o.data) ? o.data : Buffer.from(o.data, "latin1");
      parts.push(Buffer.from(`${i + 1} 0 obj\n${o.dict.replace("LEN", data.length)}\nstream\n`, "latin1"), data, Buffer.from("\nendstream\nendobj\n", "latin1"));
    }
  });
  parts.push(Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"));
  return new Uint8Array(Buffer.concat(parts));
}

/** A one-page PDF around a content stream (objects 1-5; extra objects from 6, extra resources in res). */
export function onePage(content, { res = "", extra = [] } = {}) {
  return rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${res} >> >>`,
    typeof content === "string" || Buffer.isBuffer(content) ? { dict: "<< /Length LEN >>", data: content } : content,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", ...extra]);
}
