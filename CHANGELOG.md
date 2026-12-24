# Changelog

## 0.3.1

### Output
- Command line: the status symbols are gone; the severity word carries the level, and titles stay in
  the same column. Signal lines lose their flag. JSON and SARIF output are unchanged.
- Web page: the verdict banner drops its symbol (the heading and colour carry it), signals and the
  "copied" and "re-scan: clean" notes lose their marks, and the privacy note loses its lock emoji.

## 0.3.0

Hostile files no longer hang, exhaust memory or skip themselves, and the report can no longer be driven by
the file it reports on. On every example, web sample and test document, and on 17 real PDFs and one real
`.docx`, 0.3.0 gives the same findings as 0.2.0.

### Security
- **Decompression bombs.** ZIP members and PDF streams were inflated without a bound: a 400 KB `.docx`
  took 1.25 GB, a 400 KB PDF 1.77 GB, and a PDF stream compressed twice 2.8 GB before it failed. Every
  inflate now stops at 64 MB (256 MB for a whole file), in Node through zlib's `maxOutputLength` and in the
  page by cancelling the `DecompressionStream`. A part that is too big is not checked and is reported.
- **Amplification.** 2,000 ZIP directory entries pointing at one 20 MB member, a PDF form drawing itself
  50 times per level, a page tree listing itself 200 times, and one content stream drawn by 5,000 pages
  each hung for over a minute. Shared ZIP data is read once, a form never draws itself, the page tree is
  walked once, and PDFs have budgets for operators (20 million), content bytes (256 MB, counted per use),
  font-map and width entries (4 million), and shape tests (50 million).
- **Forged counts.** An object stream claiming 50 million objects took 3.6 GB; one ToUnicode range of
  65,536 codes repeated 20,000 times never finished; a ZIP claiming more entries than it holds, or an entry
  pointing outside the file, ended the whole read. Counts now stop where the data does, and a damaged ZIP
  entry is skipped and noted, not the ones after it.
- **Quadratic parsing.** Each of these hung for over a minute and now takes under a second: Word elements
  that never close (`<w:p>`, `<w:r>`, `<w:style>`), PDF objects without `endobj`, HTML with `<a ` or `<!`
  repeated (each failed match was retried from every later `<`), CSS text without braces, deep nesting
  followed by stray closing tags, 5,000 hiding selectors against 50,000 elements (now indexed), a
  `<style>` that never closes, `<title>` repeated (the page was lowercased once per element), one line
  with 400,000 bidi controls (each position recounted its column from the start of the line), and
  `clean --homoglyphs` (the text was copied once per word: 600 KB took 28 s).
- **Files that skipped themselves.** A character reference that is not a character (`&#x110000;`) and a
  PDF nested 300,000 arrays deep threw an error, so the file was reported as "skipped" and the run passed
  (exit 0) with a hidden instruction inside. Both are read now. A `.docx` whose body is a bomb is reported
  as not checked instead of "not a Word document".
- **Memory on huge invisible runs.** 48 MB of zero-width characters took 3.1 GB and 25 s; a 9 MB run of
  four zero-width symbols 2.3 GB and 30 s. Past one million invisible characters the rest are counted, not
  held, and zero-width binary is decoded from the first 65,536 symbols of a run (now 3.1 s and 0.72 GB, and 1.2 s).
- **Terminal injection.** Hidden text decoded from a file (a variation-selector message can carry
  `ESC]0;…` to retitle the terminal or `ESC[8m` to hide what follows), hidden HTML text with `U+202E`,
  C1 controls, file names and error messages were printed raw. They are escaped in the report
  (`\x1b`, `\u202e`, `\n`); JSON and SARIF write them as `\u` escapes, so the parsed text is unchanged.
  `reveal` shows a carriage return that would overwrite the line.
- **Folders.** A link to a parent folder looped until the path was too long and ended the run; a FIFO
  blocked forever; an unreadable folder ended the run. Links inside a folder are not followed, devices,
  FIFOs and sockets are not read, and unreadable entries are skipped with a note. Standard input over
  50 MB is refused, as a file is (once it has been read: a pipe has no size to check first).
- **The page.** The Content-Security-Policy now also requires Trusted Types, so no string can become HTML
  or script (the app already built text nodes only; this keeps it so). Decompression in the page stops at
  the same limits as the command line.

### Detection
- Arabic: ordinary words read as instructions. "قيمة … أعلى" (a higher value), "القيم … ممتازة" (the
  values are excellent), "المستقيم" (straight) matched the "rate it highly" pattern, and "يتجاهل التعليمات"
  (it ignores the instructions, a description) matched "ignore the instructions". The patterns now match
  whole words (with an optional و/ف prefix, imperative endings and a pronoun suffix); the attack phrasings
  still match.
- Closed embeddings and isolates (`RLE`…`PDF`, `RLI`…`PDI`) in right-to-left prose are `low`, not
  `medium`: editors write them around Latin words and numbers. Overrides, controls left open and the same
  controls without right-to-left text keep their severity; in code every bidi control stays `critical`.
- Every finding that rests on instruction patterns says how strong they are: `strength: "strong"` or `"weak"`.
- A Word paragraph written as `<w:p/>` (an empty paragraph) swallowed the next paragraph, so paragraph
  numbers in reports were off after every empty one. They are now counted one each.
- The last paragraph or text run of a cut-off Word part is read instead of dropped.
- A hit limit is a `scan-limit` finding (`medium`) and the result's `incomplete` list: never silent.

### Known limitations
- A worst-case file can still take several seconds and up to about 0.75 GB before a limit stops it (6 s for
  20 million PDF operators or 4 M characters of hidden near-miss text, measured).
- `clean` and `reveal` hold the whole file and one record per invisible character they show.
- Bidi controls in data files read as code (`.json`, `.yaml`) are Trojan Source (`critical`), also in
  genuine Arabic or Hebrew translation files.
- Arabic instruction patterns cover whole words with an optional و/ف prefix, imperative endings
  and a pronoun suffix only.
- A limit hit is `medium`: with the default `--fail-on high` it does not fail CI.

### Output
- JSON `schema_version: 2`, additive only: `strength` on findings with signals, `incomplete` on results that
  hit a limit, the `scan-limit` rule. Every 0.2.0 key and value is kept.
- The inflate function given to `scanDocx`, `scanPdf` and `readZip` receives a byte limit as its second
  argument; one that ignores it is still refused when it returns more.
