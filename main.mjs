'use strict';
/*
 * Flatten a JSON array of objects into dotted-column CSV.
 *   node main.ts                  $MAKEFUN_INPUT_DIR/<id>.in (else /input)
 *                                 -> $MAKEFUN_OUTPUT_DIR/<id>.out (else /output)
 *   node main.ts in.json out.csv  explicit files; one arg: stdout; none: stdin
 * Plain JS (no type annotations) for Node 22 type-stripping; stdlib only.
 * Fast paths: native JSON.parse; columns in a per-segment trie so a seen
 * leaf costs one dict hit per segment instead of building+hashing the full
 * dotted name (built once per column, which also merges a dotted key "a.b"
 * with a nested a.b); cells stored pre-escaped in flat arrays, numbers kept
 * numeric for join to convert; sparse rows emitted as comma runs between
 * filled cells, dense rows via a cells-array join.
 */

const proc = globalThis.process;
const fs = proc.getBuiltinModule('node:fs');

const NEEDS_QUOTE = /[",\r\n]/;
const QUOTE_ALL = /"/g;
// A \uXXXX escape decoding to a non-ASCII code unit. When the input has
// none, the whole pipeline can run on a latin1 byte-string (one char per
// input byte): raw UTF-8 inside strings passes through byte-for-byte, and
// reading/writing latin1 is measurably cheaper than UTF-8 transcoding.
// With such an escape present we fall back to a normal UTF-8 pipeline.
// (A false hit on an escaped backslash before "u" only costs the fallback.)
const NONASCII_U = /\\u(?:00[89a-fA-F]|0[1-9a-fA-F]|[1-9a-fA-F])/;
const NONASCII = /[^\x00-\x7f]/;

function escapeField(s) {
  if (!NEEDS_QUOTE.test(s)) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replace(QUOTE_ALL, '""') + '"';
}

function makeNode(seg, parent) {
  return { c: null, id: -1, seg: seg, parent: parent };
}

function convertToCsv(text, latin1Mode) {
  const root = JSON.parse(text);
  const rows = Array.isArray(root) ? root : [root];
  const rowCount = rows.length;
  if (rowCount === 0) return '\n';

  const names = [];                       // column id -> dotted name
  const nameId = Object.create(null);     // dotted name -> column id
  const ids = [];                         // flat per-cell column ids
  const vals = [];                        // flat per-cell escaped values
  const rowStart = new Int32Array(rowCount + 1);
  const rootNode = makeNode(null, null);
  let nonAsciiName = false;

  // Assign (or reuse, for a dotted key vs nested path) a column id.
  function leafId(node) {
    const segs = [];
    for (let n = node; n.parent !== null; n = n.parent) segs.push(n.seg);
    segs.reverse();
    const name = segs.join('.');
    let id = nameId[name];
    if (id === undefined) {
      id = names.length;
      names.push(name);
      nameId[name] = id;
      if (latin1Mode && !nonAsciiName && NONASCII.test(name)) nonAsciiName = true;
    }
    node.id = id;
    return id;
  }

  function walk(obj, node) {
    let dict = node.c;
    if (dict === null) dict = node.c = Object.create(null);
    for (const k in obj) {
      const v = obj[k];
      let child = dict[k];
      if (child === undefined) child = dict[k] = makeNode(k, node);

      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, child);                   // nested object: flatten
        continue;
      }
      ids.push(child.id < 0 ? leafId(child) : child.id);
      if (Array.isArray(v)) {
        if (v.length === 0) {
          vals.push('[]');
        } else if (v.length === 1 && (typeof v[0] === 'number' ||
            typeof v[0] === 'boolean' || v[0] === null)) {
          vals.push('[' + v[0] + ']');
        } else {
          const s = JSON.stringify(v);
          // Array JSON holds no raw CR/LF; only a quote or comma can force
          // CSV quoting, and a quote implies the doubling replace.
          vals.push(s.indexOf('"') >= 0
            ? '"' + s.replace(QUOTE_ALL, '""') + '"'
            : s.indexOf(',') >= 0 ? '"' + s + '"' : s);
        }
      } else {
        const t = typeof v;
        // Numbers stay numeric: the output join converts them natively.
        vals.push(t === 'string' ? escapeField(v)
          : t === 'number' ? v
          : t === 'boolean' ? (v ? 'true' : 'false')
          : '');                          // null
      }
    }
  }

  for (let r = 0; r < rowCount; r++) {
    rowStart[r] = ids.length;
    const row = rows[r];
    if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
      walk(row, rootNode);
    } else {
      // Not per spec (rows are objects); keep the value in an unnamed column.
      let id = nameId[''];
      if (id === undefined) {
        id = names.length;
        names.push('');
        nameId[''] = id;
      }
      ids.push(id);
      vals.push(row === null ? '' : escapeField(
        typeof row === 'string' ? row : JSON.stringify(row)));
    }
  }
  rowStart[rowCount] = ids.length;

  const n = names.length;
  if (n === 0) return '\n'.repeat(rowCount + 1);

  // Header order: default string sort (UTF-16 code units). Native sort of
  // the names plus one dictionary pass beats sorting indices with a JS
  // comparator.
  const perm = new Int32Array(n);         // column id -> header position
  const headerCells = new Array(n);
  if (nonAsciiName) {
    // Latin1 mode with raw UTF-8 in some name: byte order is not UTF-16
    // order, so sort by the decoded names but emit the original bytes.
    const decoded = new Array(n);
    for (let i = 0; i < n; i++) decoded[i] = Buffer.from(names[i], 'latin1').toString('utf8');
    const sorted = decoded.slice().sort();
    const posOf = Object.create(null);
    for (let i = 0; i < n; i++) posOf[sorted[i]] = i;
    for (let i = 0; i < n; i++) {
      perm[i] = posOf[decoded[i]];
      headerCells[perm[i]] = escapeField(names[i]);
    }
  } else {
    const sorted = names.slice().sort();
    const posOf = Object.create(null);
    for (let i = 0; i < n; i++) posOf[sorted[i]] = i;
    for (let i = 0; i < n; i++) perm[i] = posOf[names[i]];
    for (let i = 0; i < n; i++) headerCells[i] = escapeField(sorted[i]);
  }

  const chunks = [headerCells.join(','), '\n'];
  const commaRuns = [''];                 // commaRuns[k] = ',' * k, lazy
  const cells = new Array(n);             // dense-row fallback buffer

  for (let r = 0; r < rowCount; r++) {
    const s = rowStart[r];
    const e = rowStart[r + 1];
    const f = e - s;
    if (f === 0) {
      let run = commaRuns[n - 1];
      if (run === undefined) run = commaRuns[n - 1] = ','.repeat(n - 1);
      chunks.push(run, '\n');
      continue;
    }
    for (let i = s; i < e; i++) ids[i] = perm[ids[i]];

    if (f * 2 >= n) {
      // Dense row: place into the cells buffer and let join do the work.
      for (let i = s; i < e; i++) cells[ids[i]] = vals[i];
      chunks.push(cells.join(','), '\n');
      for (let i = s; i < e; i++) cells[ids[i]] = undefined;
      continue;
    }

    // Sparse row: insertion-sort the few filled cells by header position,
    // then emit comma runs between them.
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
      let run = commaRuns[gap];
      if (run === undefined) run = commaRuns[gap] = ','.repeat(gap);
      chunks.push(run, vals[i]);
      prev = p;
    }
    const tail = n - 1 - prev;
    let run = commaRuns[tail];
    if (run === undefined) run = commaRuns[tail] = ','.repeat(tail);
    chunks.push(run, '\n');
  }

  return chunks.join('');
}

/* ------------------------------------------------------------------ I/O */

function writeOut(path, csv, encoding) {
  try {
    fs.writeFileSync(path, csv, encoding);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      fs.mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      fs.writeFileSync(path, csv, encoding);
    } else {
      throw e;
    }
  }
}

// Returns [csv, encoding to write it with]. Reading a Buffer and decoding
// it ourselves is faster than readFileSync(path, 'utf8').
function convertBuffer(buf) {
  if (buf.length === 0) return ['\n', 'utf8'];
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return [convertToCsv(buf.toString('utf8', 3)), 'utf8'];   // strip BOM
  }
  const text = buf.toString('latin1');
  if (NONASCII_U.test(text)) return [convertToCsv(buf.toString('utf8')), 'utf8'];
  return [convertToCsv(text, true), 'latin1'];
}

function runBatch(inputDir, outputDir) {
  const entries = fs.readdirSync(inputDir);
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    if (name.length <= 3 || !name.endsWith('.in')) continue;
    const out = convertBuffer(fs.readFileSync(inputDir + '/' + name));
    writeOut(outputDir + '/' + name.slice(0, -3) + '.out', out[0], out[1]);
  }
}

function main() {
  const argIn = proc.argv[2];
  const argOut = proc.argv[3];
  if (argIn !== undefined) {
    const out = convertBuffer(fs.readFileSync(argIn));
    if (argOut !== undefined) writeOut(argOut, out[0], out[1]);
    else proc.stdout.write(out[0], out[1]);
    return;
  }
  const envIn = proc.env.MAKEFUN_INPUT_DIR;
  if (envIn) {
    runBatch(envIn, proc.env.MAKEFUN_OUTPUT_DIR || '/output');
    return;
  }
  try {
    runBatch('/input', '/output');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      if (proc.stdin.isTTY) { proc.stdout.write('\n'); return; }
      const buf = fs.readFileSync(0);
      if (buf.length === 0) { proc.stdout.write('\n'); return; }
      const out = convertBuffer(buf);
      proc.stdout.write(out[0], out[1]);
    } else {
      throw e;
    }
  }
}

main();
