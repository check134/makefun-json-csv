/*
 * Flatten a JSON array of objects into dotted-column CSV.
 * Entry: node main.ts  ($MAKEFUN_INPUT_DIR/<id>.in -> $MAKEFUN_OUTPUT_DIR/<id>.out,
 * falling back to /input -> /output; explicit in/out args also accepted).
 * Plain JS, Node stdlib only.
 *
 * Why --no-opt: each run is a fresh one-shot process, so the optimizing
 * compiler's compile time (counted in CPU) exceeds what its code saves on
 * a single pass; the baseline compiler still runs.
 *
 * Fast paths:
 * - One latin1 byte-string pipeline end to end: the input is decoded as
 *   latin1 (one char per byte), so raw UTF-8 inside strings passes through
 *   byte-for-byte and no UTF-8 transcoding is paid on input or output.
 *   The one hazard is a \uXXXX escape decoding past ASCII: those escapes
 *   (only those) are rewritten before parsing into the UTF-8 bytes of the
 *   character they name, as latin1 chars, so parsed strings already hold
 *   the bytes the output needs. A match preceded by an odd number of
 *   backslashes is literal text ("\\u00e9"), not an escape, and is left.
 * - Native JSON.parse; columns interned in a per-segment trie (each node
 *   carries its full dotted name, built once) so a seen leaf costs one
 *   dict hit per segment; the name dictionary also merges a dotted key
 *   "a.b" with a nested a.b into one column.
 * - Cells stored pre-escaped in flat arrays. An array cell whose JSON
 *   holds quotes is stored as its split-on-quote parts, so CSV
 *   quote-doubling happens in a join instead of a replace pass that
 *   copies the whole cell first.
 * - Sparse rows are built as a small parts array (comma-run slices of
 *   one prebuilt comma string between filled cells) joined per row, so
 *   the final join only concatenates one string per row; dense rows go
 *   through a reused cells-array join. Writing cells one by one into a
 *   pre-filled buffer measured slower cold (per-call write overhead).
 * - Header sort is JavaScript's default string order; when a name holds
 *   raw UTF-8 bytes, names are decoded in one joined pass so the sort
 *   sees UTF-16 order while the emitted header keeps the original bytes.
 */
const proc = globalThis.process;
try {
  proc.getBuiltinModule('node:v8').setFlagsFromString('--no-opt');
} catch (e) { /* older runtime: run with default compilation */ }
const fs = proc.getBuiltinModule('node:fs');

const NONASCII = /[^\x00-\x7f]/; // any non-ASCII char
const NEED_QUOTE = /[",\r\n]/;   // a field holding one of these is quoted

// UTF-8 bytes of a code point >= 0x80, as latin1 chars.
function utf8Latin1(cp) {
  if (cp < 0x800) {
    return String.fromCharCode(0xc0 | (cp >> 6), 0x80 | (cp & 63));
  }
  if (cp < 0x10000) {
    return String.fromCharCode(0xe0 | (cp >> 12),
      0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return String.fromCharCode(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63),
    0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
}

// Rewrite each \uXXXX escape that decodes past ASCII into the UTF-8
// bytes of its character (surrogate pairs together). Scanning with
// indexOf and splicing only the few rewritten spots measured faster
// than a global regex replace over the whole input, most of whose
// escapes name plain ASCII letters. A \u preceded by an odd number of
// backslashes is literal text ("\\u00e9"), not an escape, and is left;
// lone surrogates (excluded by the input bounds) are left too.
function rewriteEscapes(text) {
  let i = text.indexOf('\\u');
  if (i < 0) return text;
  let parts = null;
  let last = 0;
  while (i >= 0) {
    // Past ASCII iff the first two hex digits are not both '0', or the
    // third is '8'..'f' (value >= 0x80).
    if (text.charCodeAt(i + 2) !== 48 || text.charCodeAt(i + 3) !== 48 ||
        text.charCodeAt(i + 4) >= 56) {
      let bs = 0;
      while (text.charCodeAt(i - 1 - bs) === 92) bs++;
      if (!(bs & 1)) {
        let cp = parseInt(text.slice(i + 2, i + 6), 16);
        let len = 6;
        if (cp >= 0xd800 && cp <= 0xdbff) {         // high surrogate
          const lo = text.charCodeAt(i + 6) === 92 &&
              text.charCodeAt(i + 7) === 117
            ? parseInt(text.slice(i + 8, i + 12), 16) : -1;
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            len = 12;
          } else {
            i = text.indexOf('\\u', i + 2);
            continue;
          }
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {  // lone low surrogate
          i = text.indexOf('\\u', i + 2);
          continue;
        }
        if (parts === null) parts = [];
        parts.push(text.slice(last, i), utf8Latin1(cp));
        last = i + len;
        i = text.indexOf('\\u', last);
        continue;
      }
    }
    i = text.indexOf('\\u', i + 2);
  }
  if (parts === null) return text;
  parts.push(text.slice(last));
  return parts.join('');
}

function escapeField(s) {
  // A quote alone forces quoting, so check it first and only pay the
  // regex scan for the (common) quote-free fields.
  if (s.indexOf('"') >= 0) return '"' + s.replace(/"/g, '""') + '"';
  return NEED_QUOTE.test(s) ? '"' + s + '"' : s;
}

export function convertBuffer(buf) {
  if (buf.length === 0) return Buffer.from('\n');
  let text = buf.toString('latin1',
    (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) ? 3 : 0);
  text = rewriteEscapes(text);

  let rows = JSON.parse(text);
  text = null;
  if (!Array.isArray(rows)) rows = [rows];
  const rowCount = rows.length;
  if (rowCount === 0) return Buffer.from('\n');

  const names = [];                       // column id -> dotted name
  const nameId = Object.create(null);     // dotted name -> column id
  const ids = [];                         // flat per-cell column ids
  const vals = [];                        // flat per-cell escaped values;
                                          // an array of parts = quoted array JSON
  const rowStart = new Int32Array(rowCount + 1);
  const rootNode = { c: null, id: -1, name: null }; // trie root
  let nonAsciiName = false;

  function walk(obj, node) {
    let dict = node.c;
    if (dict === null) dict = node.c = Object.create(null);
    for (const k in obj) {
      const v = obj[k];
      let child = dict[k];
      if (child === undefined) {
        child = dict[k] = {
          c: null, id: -1,
          name: node.name === null ? k : node.name + '.' + k,
        };
      }
      const t = typeof v;
      if (t === 'object' && v !== null && !Array.isArray(v)) {
        walk(v, child);                   // flatten nested object
        continue;
      }
      let id = child.id;
      if (id < 0) {
        id = nameId[child.name];
        if (id === undefined) {
          id = names.length;
          names.push(child.name);
          nameId[child.name] = id;
          nonAsciiName ||= NONASCII.test(child.name);
        }
        child.id = id;
      }
      ids.push(id);
      if (t === 'string') {
        vals.push(escapeField(v));
      } else if (t === 'number') {
        vals.push(v);                     // join converts to JSON form
      } else if (t === 'boolean') {
        vals.push(v ? 'true' : 'false');
      } else if (v === null) {
        vals.push('');
      } else {                            // array cell
        const len = v.length;             // read once, branch on it
        if (len === 0) {
          vals.push('[]');
        } else if (len === 1 && (typeof v[0] === 'number' ||
            typeof v[0] === 'boolean' || v[0] === null)) {
          vals.push('[' + v[0] + ']');
        } else {
          const s = JSON.stringify(v);
          // Array JSON holds no raw CR/LF; only a quote or comma can
          // force CSV quoting. With quotes, keep the split parts and
          // let the row join double them.
          vals.push(s.indexOf('"') >= 0 ? s.split('"')
            : s.indexOf(',') >= 0 ? '"' + s + '"' : s);
        }
      }
    }
  }

  for (let r = 0; r < rowCount; r++) {
    rowStart[r] = ids.length;
    walk(rows[r], rootNode);
  }
  rowStart[rowCount] = ids.length;
  rows = null;                            // let the parse tree be collected

  const n = names.length;
  if (n === 0) return Buffer.from('\n'.repeat(rowCount + 1));

  const perm = new Int32Array(n);         // column id -> header position
  const headerCells = new Array(n);
  if (nonAsciiName) {
    // Byte order is not UTF-16 order: decode all names in one pass
    // (joined on NUL, which a name holding a real NUL would break; the
    // length check catches that and falls back to per-name decoding),
    // sort the decoded names, emit the original bytes.
    let decoded = Buffer.from(names.join('\x00'), 'latin1')
      .toString('utf8').split('\x00');
    if (decoded.length !== n) {
      decoded = new Array(n);
      for (let i = 0; i < n; i++) {
        decoded[i] = Buffer.from(names[i], 'latin1').toString('utf8');
      }
    }
    const sorted = decoded.slice().sort();
    const posOf = Object.create(null);
    for (let i = 0; i < n; i++) posOf[sorted[i]] = i;
    for (let i = 0; i < n; i++) {
      perm[i] = posOf[decoded[i]];
      headerCells[perm[i]] = escapeField(names[i]);
    }
  } else {
    const sorted = names.slice().sort();
    for (let i = 0; i < n; i++) {
      perm[nameId[sorted[i]]] = i;
      headerCells[i] = escapeField(sorted[i]);
    }
  }
  const chunks = [headerCells.join(','), '\n'];
  const COMMA = ','.repeat(n);
  const cells = new Array(n);             // dense-row fallback buffer

  for (let r = 0; r < rowCount; r++) {
    const s = rowStart[r];
    const e = rowStart[r + 1];
    const f = e - s;
    if (f === 0) {
      chunks.push(COMMA.slice(0, n - 1), '\n');
      continue;
    }
    if (f * 2 >= n) {
      // Dense row: place into the cells buffer and let join do the work.
      for (let i = s; i < e; i++) {
        const v = vals[i];
        cells[perm[ids[i]]] = typeof v === 'object'
          ? '"' + v.join('""') + '"' : v;
      }
      chunks.push(cells.join(','), '\n');
      for (let i = s; i < e; i++) cells[perm[ids[i]]] = undefined;
      continue;
    }
    // Sparse row: permute, insertion-sort the few filled cells by header
    // position, then join comma-run slices and cells for this row only,
    // so the final join concatenates one string per row.
    for (let i = s; i < e; i++) ids[i] = perm[ids[i]];
    for (let i = s + 1; i < e; i++) {
      const id = ids[i];
      const val = vals[i];
      let j = i - 1;
      while (j >= s && ids[j] > id) {
        ids[j + 1] = ids[j];
        vals[j + 1] = vals[j];
        j--;
      }
      ids[j + 1] = id;
      vals[j + 1] = val;
    }
    const parts = [];
    let prev = -1;
    for (let i = s; i < e; i++) {
      const p = ids[i];
      const v = vals[i];
      parts.push(COMMA.slice(0, prev < 0 ? p : p - prev),
        typeof v === 'object' ? '"' + v.join('""') + '"' : v);
      prev = p;
    }
    parts.push(COMMA.slice(0, n - 1 - prev), '\n');
    chunks.push(parts.join(''));
  }

  return Buffer.from(chunks.join(''), 'latin1');
}

function writeOut(path, buf) {
  try {
    fs.writeFileSync(path, buf);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      fs.mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      fs.writeFileSync(path, buf);
    } else {
      throw e;
    }
  }
}

function runBatch(inputDir, outputDir) {
  const entries = fs.readdirSync(inputDir);
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    if (name.length <= 3 || !name.endsWith('.in')) continue;
    writeOut(outputDir + '/' + name.slice(0, -3) + '.out',
      convertBuffer(fs.readFileSync(inputDir + '/' + name)));
  }
}

function main() {
  const argIn = proc.argv[2];
  const argOut = proc.argv[3];
  if (argIn !== undefined) {
    const out = convertBuffer(fs.readFileSync(argIn));
    if (argOut !== undefined) writeOut(argOut, out);
    else fs.writeSync(1, out);
    return;
  }
  const envIn = proc.env.MAKEFUN_INPUT_DIR;
  if (envIn) {
    runBatch(envIn, proc.env.MAKEFUN_OUTPUT_DIR || '/output');
    return;
  }
  runBatch('/input', '/output');
}

const argv1 = proc.argv[1] || '';
if (argv1.endsWith('main.ts') || argv1.endsWith('main.mjs')) {
  main();
  // All output is written synchronously above; exit now instead of
  // paying heap teardown / final GC over the parse tree, which the
  // CPU clock counts. Measured ~20ms on the practice case.
  proc.exit(0);
}
