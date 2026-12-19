# Fastest Nested JSON Flattener to Dotted CSV

Flattens a JSON array of objects into one CSV table with dotted column names
in Node.js 22, entered in the [make.fun](https://make.fun) bounty
[u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).

[![make.fun · u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/getontesting/nested-json-flattener/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/getontesting/nested-json-flattener/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

## How it works

The input is valid JSON of a bounded shape, so main.ts parses it in one pass
over the text without building an object tree:

- Nested objects are walked with a scope stack; each leaf field is recorded
  with its full dotted name and a span of the source text.
- A cell is kept as a source span, not a decoded copy: a string without a
  backslash is its raw text (JSON escapes are a subset of CSV quoting, so it
  only needs its own quotes doubled), an escaped string is decoded once and
  cached, an array is compacted to its `JSON.stringify` text on first use.
- An array is scanned once: the same walk that finds its closing bracket
  drops whitespace outside strings, so the compact cell text is built
  without a second pass over the span.
- Column names are interned once, sorted with JavaScript's default order,
  and every row's cells are placed into their column slots.

## Run

The grader runs `node main.ts`; the program reads `/input/<id>.in` and writes
`/output/<id>.out` (or the directories in `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` when run locally).
