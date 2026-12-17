'use strict';
/*
 * Flatten a JSON array of objects into dotted-column CSV.
 * Entry: node main.ts  ($MAKEFUN_INPUT_DIR/<id>.in -> $MAKEFUN_OUTPUT_DIR/<id>.out,
 * falling back to /input -> /output; explicit in/out args also accepted).
 * Plain JS, Node stdlib only.
 *
 * Why --no-opt: each run is a fresh one-shot process, so the optimizing
 * compiler's compile time (counted in CPU) exceeds what its code saves on
 * a single pass; the baseline compiler still runs. Measured locally on
 * the practice case, cold CPU dropped by roughly a fifth.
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
 * - Cells stored pre-escaped in flat arrays, numbers kept numeric for
 *   join to convert. An array cell whose JSON holds quotes is stored as
 *   its split-on-quote parts, so CSV quote-doubling happens in the final
 *   join instead of a replace pass that copies the whole cell first.
 * - Sparse rows emit comma runs as slices of one prebuilt comma string
 *   (no per-run copy); dense rows go through a reused cells-array join.
 * - Header sort is JavaScript's default string order; when a name holds
 *   raw UTF-8 bytes, names are decoded in one joined pass so the sort
 *   sees UTF-16 order while the emitted header keeps the original bytes.
 */
const proc = globalThis.process;
try {
  proc.getBuiltinModule('node:v8').setFlagsFromString('--no-opt');
} catch (e) { /* older runtime: run with default compilation */ }
const fs = proc.getBuiltinModule('node:fs');

// A \uXXXX escape decoding to a non-ASCII code unit (prefix match is
// enough for the presence test).
const NONASCII_U = /\\u(?:00[89a-fA-F]|0[1-9a-fA-F]|[1-9a-fA-F])/;
// The same escapes in full, surrogate pairs first, for rewriting. Lone
// surrogates (excluded by the input bounds) match neither form: D800-DFFF
// is kept out of the single form too.
const REWRITE_U = /\\u(?:[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|00[89a-fA-F][0-9a-fA-F]|0[1-9a-fA-F][0-9a-fA-F]{2}|[1-9a-cA-C][0-9a-fA-F]{3}|[dD][0-7][0-9a-fA-F]{2}|[e-fE-F][0-9a-fA-F]{3})/g;
const NONASCII = /[^\x00-\x7f]/; // any non-ASCII char
const utf8Bytes = Object.create(null);   // escape text -> UTF-8 bytes as latin1

function rewriteEscapes(text) {
  return text.replace(REWRITE_U, (m, offset, whole) => {
    let bs = 0;
    while (whole[offset - 1 - bs] === '\\') bs++;
    if (bs & 1) return m;                 // literal \\u.... text, not an escape
    let enc = utf8Bytes[m];
    if (enc === undefined) {
      const ch = m.length > 6
        ? String.fromCharCode(parseInt(m.slice(2, 6), 16), parseInt(m.slice(8, 12), 16))
        : String.fromCharCode(parseInt(m.slice(2, 6), 16));
      enc = utf8Bytes[m] = Buffer.from(ch, 'utf8').toString('latin1');
    }
    return enc;
  });
}

function escapeField(s) {
  if (s.indexOf(',') < 0 && s.indexOf('"') < 0 &&
      s.indexOf('\n') < 0 && s.indexOf('\r') < 0) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replaceAll('"', '""') + '"';
}

export function convertBuffer(buf) {
  if (buf.length === 0) return Buffer.from('\n');
  let text = buf.toString('latin1',
    (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) ? 3 : 0);
  if (NONASCII_U.test(text)) text = rewriteEscapes(text);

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

  function leafId(child) {
    let id = nameId[child.name];
    if (id === undefined) {
      id = names.length;
      names.push(child.name);
      nameId[child.name] = id;
      if (!nonAsciiName && NONASCII.test(child.name)) nonAsciiName = true;
    }
    child.id = id;
    return id;
  }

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
      if (v !== null && typeof v === 'object') {
        if (!Array.isArray(v)) { walk(v, child); continue; }   // flatten
        ids.push(child.id < 0 ? leafId(child) : child.id);
        if (v.length === 0) {
          vals.push('[]');
        } else if (v.length === 1 && (typeof v[0] === 'number' ||
            typeof v[0] === 'boolean' || v[0] === null)) {
          vals.push('[' + v[0] + ']');
        } else {
          const s = JSON.stringify(v);
          // Array JSON holds no raw CR/LF; only a quote or comma can
          // force CSV quoting. With quotes, keep the split parts and let
          // the final join double them.
          vals.push(s.indexOf('"') >= 0 ? s.split('"')
            : s.indexOf(',') >= 0 ? '"' + s + '"' : s);
        }
      } else {
        ids.push(child.id < 0 ? leafId(child) : child.id);
        const t = typeof v;
        vals.push(t === 'string' ? escapeField(v)
          : t === 'number' ? v
          : t === 'boolean' ? (v ? 'true' : 'false')
          : '');                          // null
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
    // position, then emit comma-run slices between them.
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
    let prev = -1;
    for (let i = s; i < e; i++) {
      const p = ids[i];
      const gap = prev < 0 ? p : p - prev;
      const run = COMMA.slice(0, gap);
      const v = vals[i];
      if (typeof v === 'object') {
        chunks.push(run, '"', v[0]);
        for (let j = 1; j < v.length; j++) chunks.push('""', v[j]);
        chunks.push('"');
      } else {
        chunks.push(run, v);
      }
      prev = p;
    }
    chunks.push(COMMA.slice(0, n - 1 - prev), '\n');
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
    else proc.stdout.write(out);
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
if (argv1.endsWith('main.ts') || argv1.endsWith('main.mjs')) main();
