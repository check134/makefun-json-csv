import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';

// Pure Node nested-JSON flattener -> deterministic dotted-column CSV.
// Single pass: columns get temporary indices as first seen, rows are sparse
// arrays of already-escaped cell strings; columns are sorted once at the end.

const NEEDS_QUOTE = /[",\r\n]/;

function escapeCell(s) {
  if (!NEEDS_QUOTE.test(s)) return s;
  return '"' + (s.indexOf('"') === -1 ? s : s.replaceAll('"', '""')) + '"';
}

function convert(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  if (text.trim() === '') return '';
  let data = JSON.parse(text);
  if (!Array.isArray(data)) data = [data];
  if (data.length === 0) return '';

  const colIndex = new Map();
  const colNames = [];
  const rows = new Array(data.length);

  function setCell(row, key, value) {
    let idx = colIndex.get(key);
    if (idx === undefined) {
      idx = colNames.length;
      colIndex.set(key, idx);
      colNames.push(key);
    }
    row[idx] = value;
  }

  // Iterative fallback for very deep nesting (avoids call-stack overflow).
  function flattenDeep(root, rootPrefix, row) {
    const stack = [[root, rootPrefix]];
    while (stack.length !== 0) {
      const [obj, prefix] = stack.pop();
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const key = prefix === '' ? k : prefix + '.' + k;
        const v = obj[k];
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          stack.push([v, key]);
        } else {
          setCell(row, key, leaf(v));
        }
      }
    }
  }

  function leaf(v) {
    if (v === null) return '';
    const t = typeof v;
    if (t === 'string') return escapeCell(v);
    if (t === 'number' || t === 'boolean') return String(v);
    return escapeCell(JSON.stringify(v)); // arrays: compact JSON string
  }

  function flatten(obj, prefix, row, depth) {
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const key = prefix === '' ? k : prefix + '.' + k;
      const v = obj[k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        if (depth > 800) flattenDeep(v, key, row);
        else flatten(v, key, row, depth + 1);
      } else {
        setCell(row, key, leaf(v));
      }
    }
  }

  for (let r = 0; r < data.length; r++) {
    const item = data[r];
    const row = [];
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      flatten(item, '', row, 0);
    } else if (item !== null && item !== undefined) {
      setCell(row, 'value', leaf(item));
    }
    rows[r] = row;
  }

  const nCols = colNames.length;
  if (nCols === 0) return '';

  // Lexicographic (UTF-16 code unit) column order.
  const order = new Array(nCols);
  for (let i = 0; i < nCols; i++) order[i] = i;
  order.sort((a, b) => (colNames[a] < colNames[b] ? -1 : colNames[a] > colNames[b] ? 1 : 0));

  const lines = new Array(rows.length + 1);
  const header = new Array(nCols);
  for (let j = 0; j < nCols; j++) header[j] = escapeCell(colNames[order[j]]);
  lines[0] = header.join(',');

  const parts = new Array(nCols);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let j = 0; j < nCols; j++) {
      const v = row[order[j]];
      parts[j] = v === undefined ? '' : v;
    }
    lines[r + 1] = parts.join(',');
  }
  return lines.join('\n') + '\n';
}

const args = process.argv.slice(2);
if (args.length >= 2) {
  // Mode 1: node main.mjs input.json output.csv
  writeFileSync(args[1], convert(readFileSync(args[0], 'utf8')));
} else if (args.length === 1) {
  process.stdout.write(convert(readFileSync(args[0], 'utf8')));
} else {
  // Mode 2: /input/<id>.in -> /output/<id>.out, when such files exist.
  let inputs = null;
  try {
    inputs = readdirSync('/input').filter((f) => f.endsWith('.in'));
  } catch {
    inputs = null;
  }
  if (inputs !== null && inputs.length !== 0) {
    mkdirSync('/output', { recursive: true });
    for (const f of inputs) {
      const out = '/output/' + f.slice(0, -3) + '.out';
      writeFileSync(out, convert(readFileSync('/input/' + f, 'utf8')));
    }
  } else {
    // Mode 3: stdin -> stdout.
    process.stdout.write(convert(readFileSync(0, 'utf8')));
  }
}
