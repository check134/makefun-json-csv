'use strict';
/*
 * main.ts - flatten a JSON array of objects into a deterministic RFC 4180 CSV.
 *
 *   node main.ts                      -> /input/<id>.in  =>  /output/<id>.out
 *   node main.ts input.json out.csv   -> explicit file in / file out
 *   node main.ts input.json           -> file in / stdout out
 *   cat in.json | node main.ts        -> stdin => stdout
 *
 * Rules:
 *   - nested plain objects are flattened with dotted keys (a.b.c)
 *   - arrays are kept as compact JSON strings
 *   - null / missing / undefined become an empty field
 *   - header = every unique column name, sorted lexicographically
 *   - input row order is preserved
 *   - fields containing a comma, a double quote, CR or LF are RFC 4180 quoted,
 *     inner quotes doubled
 *
 * Written in plain JavaScript syntax (no type annotations), so it runs
 * unchanged on Node 22 type-stripping.  Standard library only, no dependencies.
 */

const proc = globalThis.process;

/* Resolve `fs` without import/require, so the same file works whether Node
 * loads it as CommonJS or as an ES module. */
let fs = null;
if (typeof proc.getBuiltinModule === 'function') {
  fs = proc.getBuiltinModule('node:fs');
} else if (typeof require === 'function') {
  fs = require('node:fs');
}

/* ------------------------------------------------------------------ fields */

const NEEDS_QUOTE = /[",\r\n]/;
const QUOTE_ALL = /"/g;

function escapeField(s) {
  if (s.length === 0 || !NEEDS_QUOTE.test(s)) return s;
  // Only pay for the replace when the field actually holds a quote.
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replace(QUOTE_ALL, '""') + '"';
}

/* Iterative JSON encoder, used only when native JSON.stringify overflows the
 * stack on pathologically deep arrays. Values always come from JSON.parse, so
 * only null/bool/number/string/array/object can appear. */
function encodeJsonIterative(root) {
  const out = [];
  const stV = [];
  const stKind = [];
  const stIdx = [];
  const stKeys = [];
  let cur = root;
  let fresh = true;

  for (;;) {
    if (fresh) {
      fresh = false;
      if (cur === null || cur === undefined) {
        out.push('null');
      } else {
        const t = typeof cur;
        if (t === 'number' || t === 'string' || t === 'boolean') {
          out.push(JSON.stringify(cur));
        } else if (Array.isArray(cur)) {
          if (cur.length === 0) {
            out.push('[]');
          } else {
            out.push('[');
            stV.push(cur); stKind.push(0); stIdx.push(0); stKeys.push(null);
            cur = cur[0]; fresh = true; continue;
          }
        } else {
          const keys = Object.keys(cur);
          if (keys.length === 0) {
            out.push('{}');
          } else {
            out.push('{');
            stV.push(cur); stKind.push(1); stIdx.push(0); stKeys.push(keys);
            cur = cur[keys[0]]; fresh = true; continue;
          }
        }
      }
    }

    for (;;) {
      const depth = stV.length;
      if (depth === 0) return out.join('');
      const d = depth - 1;
      const i = ++stIdx[d];
      if (stKind[d] === 0) {
        const arr = stV[d];
        if (i >= arr.length) {
          out.push(']');
          stV.pop(); stKind.pop(); stIdx.pop(); stKeys.pop();
          continue;
        }
        out.push(',');
        cur = arr[i]; fresh = true;
        break;
      }
      const obj = stV[d];
      const keys = stKeys[d];
      if (i >= keys.length) {
        out.push('}');
        stV.pop(); stKind.pop(); stIdx.pop(); stKeys.pop();
        continue;
      }
      out.push(',', JSON.stringify(keys[i]), ':');
      cur = obj[keys[i]]; fresh = true;
      break;
    }
  }
}

function compactJson(v) {
  // Native is much faster; the fallback only triggers on very deep nesting.
  try {
    const s = JSON.stringify(v);
    if (s !== undefined) return s;
  } catch (e) {
    /* RangeError: Maximum call stack size exceeded */
  }
  return encodeJsonIterative(v);
}

function toField(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return '' + v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return compactJson(v);
  return compactJson(v);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/* ------------------------------------------------------------------ CSV */

function buildCsv(root) {
  const rows = Array.isArray(root) ? root : [root];
  const rowCount = rows.length;
  // Empty input still emits the header line (empty) plus its terminator.
  if (rowCount === 0) return '\n';

  const nameId = new Map();      // column name -> id
  const names = [];              // id -> column name
  const rowPairs = new Array(rowCount);  // per row: [id, value, id, value, ...]

  // Explicit stacks: arbitrary nesting depth, no recursion.
  const fObj = [];
  const fKeys = [];
  const fIdx = [];
  const fPre = [];

  for (let r = 0; r < rowCount; r++) {
    const row = rows[r];
    const pairs = [];

    if (isPlainObject(row)) {
      fObj.length = 0; fKeys.length = 0; fIdx.length = 0; fPre.length = 0;
      fObj.push(row); fKeys.push(Object.keys(row)); fIdx.push(0); fPre.push('');

      while (fObj.length > 0) {
        const d = fObj.length - 1;
        const keys = fKeys[d];
        const i = fIdx[d];
        if (i >= keys.length) {
          fObj.pop(); fKeys.pop(); fIdx.pop(); fPre.pop();
          continue;
        }
        fIdx[d] = i + 1;

        const k = keys[i];
        const v = fObj[d][k];
        const pre = fPre[d];
        const name = pre.length === 0 ? k : pre + '.' + k;

        if (isPlainObject(v)) {
          fObj.push(v); fKeys.push(Object.keys(v)); fIdx.push(0); fPre.push(name);
        } else {
          let id = nameId.get(name);
          if (id === undefined) {
            id = names.length;
            names.push(name);
            nameId.set(name, id);
          }
          pairs.push(id, toField(v));
        }
      }
    } else {
      // Row is not an object (null, array, scalar): keep it losslessly in an
      // unnamed first column instead of dropping data.
      let id = nameId.get('');
      if (id === undefined) {
        id = names.length;
        names.push('');
        nameId.set('', id);
      }
      pairs.push(id, toField(row));
    }

    rowPairs[r] = pairs;
  }

  const n = names.length;

  // Lexicographic header order, plus the old-id -> new-position permutation.
  const order = new Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => {
    const x = names[a];
    const y = names[b];
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const perm = new Int32Array(n);
  for (let i = 0; i < n; i++) perm[order[i]] = i;

  const lines = new Array(rowCount + 1);

  let header = '';
  for (let i = 0; i < n; i++) {
    const cell = escapeField(names[order[i]]);
    header = i === 0 ? cell : header + ',' + cell;
  }
  lines[0] = header;

  const cells = new Array(n);
  for (let r = 0; r < rowCount; r++) {
    const pairs = rowPairs[r];
    if (n === 0) { lines[r + 1] = ''; continue; }
    // Sparse array: unset slots join as empty strings. One buffer is reused
    // across rows and cleared afterwards, so no per-row allocation.
    const pairCount = pairs.length;
    let p = 0;
    for (; p < pairCount; p += 2) {
      cells[perm[pairs[p]]] = escapeField(pairs[p + 1]);
    }
    lines[r + 1] = cells.join(',');
    for (p = 0; p < pairCount; p += 2) cells[perm[pairs[p]]] = undefined;
  }

  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ I/O */

function readTextFile(path) {
  return fs.readFileSync(path, 'utf8');
}

function writeTextFile(path, text) {
  fs.writeFileSync(path, text);
}

function readStdin() {
  if (proc.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    return '';
  }
}

function parseJson(text) {
  let s = text;
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);   // strip UTF-8 BOM
  const len = s.length;
  let i = 0;
  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 10 || c === 13 || c === 9) i++;
    else break;
  }
  if (i === len) return [];                          // empty / whitespace only
  return JSON.parse(s);
}

function isDirectory(path) {
  try {
    return fs.statSync(path).isDirectory();
  } catch (e) {
    return false;
  }
}

function convertToCsv(text) {
  return buildCsv(parseJson(text));
}

function runBatch(inputDir, outputDir) {
  const entries = fs.readdirSync(inputDir);
  if (!isDirectory(outputDir)) {
    try { fs.mkdirSync(outputDir, { recursive: true }); } catch (e) { /* exists */ }
  }
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    if (name.length <= 3 || name.slice(-3) !== '.in') continue;
    const id = name.slice(0, -3);
    const csv = convertToCsv(readTextFile(inputDir + '/' + name));
    writeTextFile(outputDir + '/' + id + '.out', csv);
  }
}

function main() {
  const argv = proc.argv;
  const argIn = argv[2];
  const argOut = argv[3];

  if (argIn !== undefined) {
    const csv = convertToCsv(readTextFile(argIn));
    if (argOut !== undefined) writeTextFile(argOut, csv);
    else proc.stdout.write(csv);
    return;
  }

  if (isDirectory('/input')) {
    runBatch('/input', '/output');
    return;
  }

  proc.stdout.write(convertToCsv(readStdin()));
}

main();
