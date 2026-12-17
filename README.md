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
    cat input.json | node main.ts       # stdin -> stdout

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

- Native `JSON.parse`; columns live in a trie keyed by single path segments,
  so a previously seen leaf costs one dictionary hit per segment instead of
  concatenating and hashing the full dotted name (built once per column).
- Cells are stored pre-escaped in two flat arrays; numbers stay numeric and
  are converted by the output join. Sparse rows are emitted as comma runs
  between filled cells; dense rows go through a cells-array join.
- When the input contains no `\uXXXX` escape decoding to non-ASCII, the
  pipeline runs on a latin1 byte-string (raw UTF-8 passes through
  byte-for-byte; header sorting still uses decoded names), which avoids
  UTF-8 transcoding on read and write. Otherwise it falls back to UTF-8.

## Example

Input:

    [{"id":1,"user":{"name":"Ada","age":30}},{"id":2,"user":{"name":"Bob, Jr."},"active":true}]

Output:

    active,id,user.age,user.name
    ,1,30,Ada
    true,2,,"Bob, Jr."
