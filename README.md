# JSON array -> dotted CSV, fast

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce) [![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/check134/makefun-json-csv/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce) [![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/check134/makefun-json-csv/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

Entry for the make.fun bounty at https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce

Flattens a JSON array of objects into a CSV table with dotted column names.
Node 22, standard library only, no dependencies, no network. `main.ts` is a
one-line shim importing `main.mjs`, so the entry code skips type-stripping.

## Run

    node main.ts                        # $MAKEFUN_INPUT_DIR/<id>.in -> $MAKEFUN_OUTPUT_DIR/<id>.out
                                        # (falling back to /input -> /output)
    node main.ts input.json output.csv  # explicit file in, file out
    node main.ts input.json             # file in, stdout out

## Transformation

| input value | output field |
| --- | --- |
| nested object | flattened with dotted keys: `{"a":{"b":{"c":1}}}` -> `a.b.c` |
| array | compact JSON text: `[1,{"x":2}]` -> `[1,{"x":2}]` |
| `null` / missing key | empty field (a null still names its column) |
| string | decoded text |
| number | `JSON.stringify` form (`1e+21`, `0.000001`) |
| boolean | `true` / `false` |

- Header: every unique column name across all rows, sorted in JavaScript's
  default string order (UTF-16 code units). A dotted key `"a.b"` and a nested
  `a.b` name the same column. Empty objects contribute no columns.
- Row order is preserved. Every line ends with one LF, including the last;
  `[]` produces a single LF.
- A field (header names included) is quoted exactly when it contains a comma,
  a double quote, CR or LF; inner quotes are doubled.

## Implementation notes

- Each run is a fresh one-shot process, so the entry sets V8's `--no-opt`
  flag (via `node:v8`): the optimizing compiler's compile time costs more
  CPU than its code saves on a single pass; the baseline compiler still runs.
  Output is written synchronously and the process exits immediately after,
  skipping heap teardown over the parse tree.
- The whole pipeline runs on a latin1 byte-string (one char per input byte),
  so raw UTF-8 inside strings passes through byte-for-byte and no UTF-8
  transcoding is paid on input or output. The one hazard, a `\uXXXX` escape
  decoding past ASCII, is rewritten before parsing into the UTF-8 bytes of
  the character it names, found by an `indexOf` scan that splices only the
  few rewritten spots (a match preceded by an odd number of backslashes
  is literal text, not an escape, and is left alone). Header sorting still
  uses decoded names, so it follows UTF-16 code-unit order.
- Native `JSON.parse`; columns live in a trie keyed by single path segments
  (each node carries its full dotted name, built once), so a previously seen
  leaf costs one dictionary hit per segment instead of concatenating and
  hashing the full dotted name.
- Cells are stored pre-escaped in two flat arrays. An array cell whose
  JSON holds quotes is stored as its split-on-quote parts, so CSV
  quote-doubling happens in a join instead of a replace pass copying the
  whole cell first. Sparse rows are joined per row from comma-run slices
  between filled cells, so the final join concatenates one string per
  row; dense rows go through a reused cells-array join. Field escaping
  checks for a quote before running the quoting regex, since a quote
  alone already forces the field to be quoted.

## Example

Input:

    [{"id":1,"user":{"name":"Ada","age":30}},{"id":2,"user":{"name":"Bob, Jr."},"active":true}]

Output:

    active,id,user.age,user.name
    ,1,30,Ada
    true,2,,"Bob, Jr."
