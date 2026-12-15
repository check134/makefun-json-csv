# Nested JSON Flattener to Dotted CSV

Pure Node.js (`main.mjs`, no dependencies) solution for the make.fun bounty
"Fastest Nested JSON Flattener to Dotted CSV".

## Behavior

- Reads a JSON array of objects.
- Flattens nested plain objects with dotted keys (e.g. `a.b.c`).
- Keeps arrays as compact JSON strings.
- Emits `null` and missing fields as empty strings.
- Sorts all unique column names lexicographically for the header row.
- Preserves input row order.
- Quotes fields containing commas, quotes, or newlines (RFC 4180).

## Usage

```sh
# File mode
node main.mjs input.json output.csv

# Batch mode: with no arguments, if /input/<id>.in files exist,
# each is converted to /output/<id>.out

# Pipe mode: otherwise reads stdin and writes stdout
cat input.json | node main.mjs > output.csv
```

## Example

Input:

```json
[{"id":1,"user":{"name":"Ada","age":30}},{"id":2,"user":{"name":"Bob, Jr."},"active":true}]
```

Output:

```csv
active,id,user.age,user.name
,1,30,Ada
true,2,,"Bob, Jr."
```

## Implementation notes

Single pass over the parsed data: columns receive temporary indices as first
seen, rows are sparse arrays of pre-escaped cell strings, and columns are
sorted once at the end. Very deep nesting switches to an iterative traversal
to avoid call-stack overflow.
