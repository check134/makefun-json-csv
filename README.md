# JSON array -> deterministic CSV

`main.ts` flattens a JSON array of objects into a deterministic RFC 4180 CSV
table. Node 22, standard library only, no dependencies, no network.

## Run

    node main.ts                        # scoring mode: /input/<id>.in -> /output/<id>.out
    node main.ts input.json output.csv  # explicit file in, file out
    node main.ts input.json             # file in, stdout out
    cat input.json | node main.ts       # stdin -> stdout

Mode selection: explicit arguments win; otherwise, if `/input` exists the whole
directory is converted (`<id>.in` -> `/output/<id>.out`); otherwise stdin is
read and the CSV is written to stdout.

## Transformation

| input value | output field |
| --- | --- |
| nested object | flattened with dotted keys: `{"a":{"b":{"c":1}}}` -> `a.b.c` |
| array | compact JSON string: `[1,{"x":2}]` -> `[1,{"x":2}]` |
| `null`, missing key, `undefined` | empty string |
| string | verbatim |
| number | JSON number text (`30` -> `30`, `1.5` -> `1.5`) |
| boolean | `true` / `false` |

- Header: every unique column name across all rows, sorted lexicographically
  (UTF-16 code-unit order, i.e. `a.b` sorts after `a` but before `ab`).
- Row order is preserved exactly as in the input array.
- A field is quoted (RFC 4180) when it contains a comma, a double quote, CR or
  LF; inner quotes are doubled. Header cells follow the same rule. Output ends
  with a trailing newline.
- Duplicate names produced by collisions (`{"a":{"b":1},"a.b":2}`) resolve to
  the value seen last in document order.
- Empty objects (`{}`) contribute no columns.
- A row that is not an object (`null`, a scalar, an array) is emitted under the
  empty-string column instead of being silently dropped.
- An empty input array (or empty/whitespace-only input) produces empty output.

## Implementation notes

- `JSON.parse` for the fast path; flattening uses an explicit frame stack, so
  nesting depth is bounded by memory, not by the call stack (verified at 200,000
  levels).
- Arrays are encoded with native `JSON.stringify` and fall back to an iterative
  encoder if the native one overflows the stack on deeply nested arrays.
- `fs` is obtained via `process.getBuiltinModule('node:fs')`, so the same file
  runs whether Node loads it as CommonJS or ESM. The source uses no TypeScript
  syntax, so type stripping is a no-op.
- Columns are indexed once into a `Map`; each row is written into a sparse
  array and joined natively, with one `writeFileSync` per output file.

## Example

Input:

    [{"id":1,"user":{"name":"Ada","age":30}},{"id":2,"user":{"name":"Bob, Jr."},"active":true}]

Output:

    active,id,user.age,user.name
    ,1,30,Ada
    true,2,,"Bob, Jr."

## make.fun

Entry for [Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce) on make.fun.

![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)
![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/check134/makefun-json-csv/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/check134/makefun-json-csv/reward.svg)
