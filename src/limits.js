// How much work one file may cost. A hostile file (a decompression bomb, a forged count, a loop) stops at
// these bounds instead of taking the machine down; a bound that is hit is reported, never silent.
// Real documents stay far below them.

export const LIMITS = {
  file: 50 * 1024 * 1024,             // input file (CLI; the page takes 20 MB)
  inflate: 64 * 1024 * 1024,          // one decompressed ZIP member or PDF stream
  inflateTotal: 256 * 1024 * 1024,    // everything decompressed for one file
  pdfOps: 20e6,                       // content-stream tokens run for one PDF, forms included
  pdfContent: 256 * 1024 * 1024,      // content-stream bytes run for one PDF: a stream drawn by many pages counts each time
  pdfCells: 4e6,                      // ToUnicode and width entries for one PDF
  pdfGeometry: 50e6,                  // fill and clip tests for one PDF (colour behind text)
  pdfPages: 5000,
  pdfDepth: 200,                      // nesting of arrays and dictionaries
  selectorTests: 20e6,                // CSS selector tests against elements, per page
  invisibles: 1e6,                    // invisible characters analysed one by one in one text
  instructions: 4 * 1024 * 1024,      // hidden text read for instructions to a model, per file (characters)
};

/** An inflate step that stops at max bytes, whichever inflate the caller gave (zlib, DecompressionStream). */
export async function inflateBounded(inflate, data, max) {
  let out;
  try { out = await inflate(data, max); } catch (e) {
    if (e && e.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge(max);
    throw e;
  }
  if (out.length > max) throw tooLarge(max);       // an inflate that ignores max: still refuse what it gave
  return out;
}

function tooLarge(max) {
  return Object.assign(new RangeError(`decompresses to more than ${max / 1048576} MB`), { code: "ERR_BUFFER_TOO_LARGE" });
}

/**
 * Inflate with DecompressionStream (browsers, Node 18+), cancelled as soon as it passes max bytes.
 * partial: keep what decoded before damage or a cut-off end (PDF streams), as zlib's sync flush does.
 */
export async function streamInflate(format, data, max, partial) {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((total += value.length) > max) { reader.cancel().catch(() => {}); throw tooLarge(max); }
      parts.push(value);
    }
  } catch (e) { if (e.code === "ERR_BUFFER_TOO_LARGE" || !partial || !parts.length) throw e; }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
