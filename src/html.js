// Text in a web page or an HTML e-mail that a person never sees but a model reading the page does:
// elements hidden with CSS or the hidden attribute, white-on-white text, zero-size text, text pushed
// off screen, comments and attributes. No DOM needed, so it runs the same in Node and the browser.

import { LIMITS } from "./limits.js";

const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const RAW = new Set(["script", "style", "textarea", "title", "noscript", "xmp"]);
// Linear on any input: whatever is left open (a comment, <!, <?, a quoted value, a tag) runs to the end of the
// input, as it does in a browser, instead of failing and being retried from every later "<".
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^>]*(?:>|$)|<\?[^>]*(?:>|$)|<\/?([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s"'=<>`]+))?)*)\s*\/?(?:>|$)/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"?|'([^']*)'?|([^\s"'=<>`]+)))?/g;

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00A0", shy: "\u00AD", zwsp: "\u200B",
  ZeroWidthSpace: "\u200B", zwj: "\u200D", zwnj: "\u200C", lrm: "\u200E", rlm: "\u200F", NoBreak: "\u2060",
  ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", hairsp: "\u200A" };

/** HTML entities decoded, plus map[i] = offset in the source of decoded character i (for positions). */
export function decodeEntities(src) {
  const parts = [];
  const map = new Uint32Array(src.length + 1);       // an entity never decodes longer than it is written
  const rx = /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g;
  let last = 0, n = 0, m;
  const copy = (from, to) => { parts.push(src.slice(from, to)); for (let i = from; i < to; i++) map[n++] = i; };
  while ((m = rx.exec(src))) {
    copy(last, m.index);
    let ch = null;
    if (m[1][0] === "#") {
      const cp = m[1][1] === "x" || m[1][1] === "X" ? parseInt(m[1].slice(2), 16) : parseInt(m[1].slice(1), 10);
      if (cp > 0 && cp <= 0x10ffff) ch = String.fromCodePoint(cp);
    } else ch = NAMED[m[1]] ?? null;
    if (ch === null) copy(m.index, rx.lastIndex);
    else { parts.push(ch); for (let k = 0; k < ch.length; k++) map[n++] = m.index; }
    last = rx.lastIndex;
  }
  copy(last, src.length);
  map[n] = src.length;
  return { text: parts.join(""), map: map.subarray(0, n + 1) };
}

function attrs(s) {
  const out = {};
  for (const m of (s || "").matchAll(ATTR)) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "").text;
  return out;
}

function decls(style) {
  const out = {};
  for (const part of (style || "").split(";")) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim().toLowerCase().replace(/\s*!important$/, "");
  }
  return out;
}

const WHITE = /^(#fff|#ffffff|#fefefe|#fdfdfd|white|rgb\(\s*25[0-5]\s*,\s*25[0-5]\s*,\s*25[0-5]\s*\)|rgba\(\s*25[0-5]\s*,\s*25[0-5]\s*,\s*25[0-5]\s*,\s*1(\.0+)?\s*\))$/;
const px = (v) => {
  const m = /^(-?[\d.]+)(px|pt|em|rem|%)?$/.exec(v || "");
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === "em" || m[2] === "rem" ? n * 16 : m[2] === "pt" ? n * 1.33 : m[2] === "%" ? null : n;
};

/** Why these declarations hide text from a reader, or null. */
export function hidingReason(style) {
  const d = decls(style);
  if (d.display === "none") return "display:none";
  if (d.visibility === "hidden" || d.visibility === "collapse") return "visibility:hidden";
  if (d.opacity !== undefined && parseFloat(d.opacity) <= 0.05) return `opacity:${d.opacity}`;
  const fs = px(d["font-size"]);
  if (fs !== null && fs <= 2) return `font-size:${d["font-size"]}`;
  if (d.color === "transparent" || /rgba\([^)]*,\s*0(\.0+)?\s*\)$/.test(d.color || "")) return "transparent text";
  const bg = d["background-color"] || d.background;
  const concrete = (c) => c && !/^(inherit|initial|unset|revert|currentcolor|transparent|none)$/.test(c) && !/var\(/.test(c) &&
    /^(#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-z]+)$/.test(c);
  if (concrete(d.color) && concrete(bg) && d.color === bg) return `text colour equals background (${d.color})`;
  if (d.color && WHITE.test(d.color) && !(bg && !WHITE.test(bg))) return `white text (${d.color})`;
  for (const side of ["left", "top", "right", "text-indent", "margin-left", "margin-top"]) {
    const v = px(d[side]);
    if (v !== null && v <= -999) return `moved off screen (${side}:${d[side]})`;
  }
  if (/^rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)$/.test(d.clip || "")) return "clip:rect(0 0 0 0)";
  if (/inset\(\s*(50%|100%)|circle\(\s*0/.test(d["clip-path"] || "")) return `clip-path:${d["clip-path"]}`;
  if (/scale\(\s*0(\.0+)?\s*\)/.test(d.transform || "")) return "transform:scale(0)";
  const zero = (v) => v !== undefined && px(v) === 0;
  if ((zero(d.width) || zero(d.height) || zero(d["max-height"]) || zero(d["max-width"])) && d.overflow === "hidden") {
    return "zero-size box with overflow:hidden";
  }
  return null;
}

/** Simple selectors (tag, .class, #id, tag.class) from <style> blocks whose rules hide text. */
function hiddenSelectors(css) {
  const out = new Map();
  const blocks = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "").split("}");
  for (const block of blocks.slice(0, -1)) {         // "selector{declarations" for every rule that closes
    const open = block.lastIndexOf("{");
    if (open < 0) continue;
    const head = block.slice(0, open);
    const selectors = head.slice(Math.max(head.lastIndexOf("{"), head.lastIndexOf("@")) + 1);
    const reason = selectors.trim() ? hidingReason(block.slice(open + 1)) : null;
    if (!reason) continue;
    for (let sel of selectors.split(",")) {
      sel = sel.trim().split(/[\s>+~]+/).pop();                // the element the rule lands on
      if (sel && !/[:[]/.test(sel)) out.set(sel.toLowerCase(), reason);
    }
  }
  return out;
}

/**
 * The hiding rules, indexed by the one part an element must have (its id, else its first class, else its tag),
 * so an element is only tested against rules that could apply to it.
 */
function selectorIndex(selectors) {
  const index = new Map();
  let order = 0;
  for (const [sel, why] of selectors) {
    const m = /^([a-z][\w-]*)?((?:[.#][\w-]+)*)$/.exec(sel);
    if (!m || !(m[1] || m[2])) { order++; continue; }
    const parts = m[2].match(/[.#][\w-]+/g) || [];
    const rule = { order: order++, sel, why, tag: m[1], classes: parts.filter((p) => p[0] === ".").map((p) => p.slice(1)),
      ids: parts.filter((p) => p[0] === "#").map((p) => p.slice(1)) };
    const key = rule.ids.length ? "#" + rule.ids[0] : rule.classes.length ? "." + rule.classes[0] : rule.tag;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(rule);
  }
  return index;
}

/** The first hiding rule (in stylesheet order) that matches this element: "reason (via selector)", or null. */
function hiddenBy(index, tag, a, budget) {
  if (!index.size) return null;
  const classes = new Set((a.class || "").toLowerCase().split(/\s+/).filter(Boolean));
  const id = (a.id || "").toLowerCase();
  let best = null;
  for (const key of [tag, id && "#" + id, ...[...classes].map((c) => "." + c)]) {
    for (const r of index.get(key) || []) {
      if (--budget.left < 0) return best && `${best.why} (via ${best.sel})`;
      if ((!best || r.order < best.order) && (!r.tag || r.tag === tag) && r.classes.every((c) => classes.has(c)) && r.ids.every((x) => x === id)) best = r;
    }
  }
  return best && `${best.why} (via ${best.sel})`;
}

/**
 * Everything hidden in an HTML document.
 * regions:  [{ start, end, tag, reason, text }]   hidden elements and the text inside them
 * comments: [{ start, end, text }]
 * attributes: [{ start, name, text }]   alt / title / aria-label / hidden input values (models read these)
 */
export function hiddenHtml(src) {
  let css = "";
  for (const m of src.matchAll(/<style\b[^<>]*>([\s\S]*?)(?:<\/style>|$)/gi)) css += m[1] + "\n";
  const index = selectorIndex(hiddenSelectors(css)), budget = { left: LIMITS.selectorTests };
  const regions = [], comments = [], attributes = [];
  const stack = [], open = new Map();                  // open: how many elements of each tag are on the stack
  let current = null;                                    // the outermost hidden element being collected
  let last = 0;
  const addText = (s) => { if (current) current.text += s; };
  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(src))) {
    if (m.index > last) addText(decodeEntities(src.slice(last, m.index)).text);
    last = TOKEN.lastIndex;
    const tok = m[0];
    if (tok.startsWith("<!--")) {
      const text = tok.replace(/^<!--|-->$/g, "").trim();
      if (text) comments.push({ start: m.index, end: TOKEN.lastIndex, text });
      continue;
    }
    if (!m[1]) continue;
    const tag = m[1].toLowerCase();
    if (tok[1] === "/") {                                // closing tag: pop to its opener
      if (!open.get(tag)) continue;                    // a stray closing tag costs nothing
      let i = stack.length - 1;
      while (stack[i].tag !== tag) i--;
      const popped = stack.splice(i);
      for (const f of popped) open.set(f.tag, open.get(f.tag) - 1);
      if (current && popped.includes(current.frame)) {
        current.end = TOKEN.lastIndex;
        current.text = current.text.replace(/\s+/g, " ").trim();
        if (current.text) regions.push({ start: current.start, end: current.end, tag: current.tag, reason: current.reason, text: current.text });
        current = null;
      }
      continue;
    }
    const a = attrs(m[2]);
    for (const name of ["alt", "title", "aria-label", "placeholder", "content"]) {
      if (a[name] && a[name].trim().length > 2) attributes.push({ start: m.index, name, text: a[name].trim() });
    }
    if (tag === "input" && (a.type || "").toLowerCase() === "hidden" && a.value) {
      attributes.push({ start: m.index, name: "hidden input value", text: a.value });
    }
    let reason = null;
    if ("hidden" in a) reason = "hidden attribute";
    else if (a.style) reason = hidingReason(a.style);
    if (!reason) reason = hiddenBy(index, tag, a, budget);
    if (tag === "template") reason = reason || "template (never rendered)";
    if (RAW.has(tag) && !tok.endsWith("/>")) {           // raw text: skip to the closing tag
      const closing = new RegExp(`</${tag}`, "gi");   // tag is one of RAW: a plain word
      closing.lastIndex = TOKEN.lastIndex;
      const close = closing.exec(src)?.index ?? -1;
      const end = close < 0 ? src.length : close;
      if (tag === "noscript" || tag === "textarea") {
        const inner = src.slice(TOKEN.lastIndex, end).replace(/<[^>]+>/g, " ");
        const text = decodeEntities(inner).text.replace(/\s+/g, " ").trim();
        if (text && (reason || tag === "noscript")) {
          regions.push({ start: m.index, end, tag, reason: reason || "noscript (shown only without JavaScript)", text });
        }
      }
      TOKEN.lastIndex = close < 0 ? src.length : close;
      last = TOKEN.lastIndex;
      continue;
    }
    if (VOID.has(tag) || tok.endsWith("/>")) continue;
    const frame = { tag };
    stack.push(frame);
    open.set(tag, (open.get(tag) || 0) + 1);
    if (reason && !current) current = { start: m.index, end: m.index, tag, reason, text: "", frame };
  }
  if (current) {
    current.text = (current.text + decodeEntities(src.slice(last)).text).replace(/\s+/g, " ").trim();
    current.end = src.length;
    if (current.text) regions.push({ start: current.start, end: current.end, tag: current.tag, reason: current.reason, text: current.text });
  }
  const limits = budget.left < 0 ? [`more than ${LIMITS.selectorTests / 1e6} million CSS selector tests: later elements were not matched against the page's hiding rules`] : [];
  return { regions, comments, attributes, limits };
}

/** The document without its hidden elements and comments (for cleaning). */
export function stripHidden(src) {
  const { regions, comments } = hiddenHtml(src);
  const cuts = [...regions, ...comments].map((r) => [r.start, r.end]).sort((x, y) => x[0] - y[0]);
  let out = "", pos = 0, removed = 0;
  for (const [s, e] of cuts) {
    if (s < pos) continue;
    out += src.slice(pos, s);
    pos = e;
    removed++;
  }
  return { text: out + src.slice(pos), removed };
}
