import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Nested JSON -> dotted CSV, tuned for speed.
//
// The input is valid JSON with a bounded shape (an array of objects, at most
// 4 MiB, 32 levels), so the parser leans on that: one pass over the text, no
// validation beyond what the shape needs, and cells kept as spans of the
// source text instead of decoded and re-encoded copies. A string's text
// between its quotes is kept verbatim when it holds no backslash, because
// JSON escapes are a subset of CSV quoting: a raw span only needs its own
// quotes doubled. An escaped string is decoded once and cached; numbers,
// true, false and null reuse their spans too, and an array is compacted to
// its JSON.stringify text on first use.
//
// Column names are the sorted union over all rows, so they are collected
// while parsing (each interned once), sorted with the default UTF-16 order,
// and every row's fields are then placed into their column slots.

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

function isWs(c: number): boolean {
  return c === 32 || c === 10 || c === 13 || c === 9;
}

function skipWs(s: string, i: number, n: number): number {
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 10 && c !== 13 && c !== 9) return i;
    i++;
  }
  return i;
}

// i is just past an opening quote: returns the index just past the closing one.
function skipString(s: string, i: number, n: number): number {
  for (;;) {
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 34 || c === 92) break;
      i++;
    }
    if (i >= n) return n;
    if (s.charCodeAt(i) === 92) {
      i += 2;
      continue;
    }
    return i + 1;
  }
}

// Decodes one JSON string starting at its opening quote.
function decodeString(s: string, i: number): string {
  const n = s.length;
  let out = '';
  let j = i + 1;
  while (j < n) {
    const c = s.charCodeAt(j);
    if (c === 34) return out;
    if (c !== 92) {
      let k = j;
      while (k < n) {
        const d = s.charCodeAt(k);
        if (d === 34 || d === 92) break;
        k++;
      }
      out += s.slice(j, k);
      j = k;
      continue;
    }
    const e = s.charCodeAt(j + 1);
    switch (e) {
      case 110: out += '\n'; j += 2; break;
      case 116: out += '\t'; j += 2; break;
      case 114: out += '\r'; j += 2; break;
      case 98: out += '\b'; j += 2; break;
      case 102: out += '\f'; j += 2; break;
      case 117: {
        const cp = parseInt(s.slice(j + 2, j + 6), 16);
        if (cp >= 0xd800 && cp <= 0xdbff && s.charCodeAt(j + 6) === 92 && s.charCodeAt(j + 7) === 117) {
          out += String.fromCharCode(cp, parseInt(s.slice(j + 8, j + 12), 16));
          j += 12;
        } else {
          out += String.fromCharCode(cp);
          j += 6;
        }
        break;
      }
      default: out += s[j + 1]; j += 2;
    }
  }
  return out;
}

// i is just past a value's first character: returns the index just past it.
function skipScalar(s: string, i: number, n: number): number {
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 44 || c === 125 || c === 93 || isWs(c)) return i;
    i++;
  }
  return n;
}

// i is just past '[': returns the index just past its matching ']'.
function skipArray(s: string, i: number, n: number): number {
  let depth = 1;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 34) {
      i = skipString(s, i + 1, n);
      continue;
    }
    if (c === 91) depth++;
    else if (c === 93 && --depth === 0) return i + 1;
    i++;
  }
  return n;
}

// Kinds: 0 string, 1 span kept as written (number, true, false), 2 array
// (needs its whitespace stripped), 3 literal (null: the empty cell).
interface Val {
  k: number;
  s: string;
  a1: number;
  a2: number;
  d: string | null;
}

interface Field {
  name: string;
  val: Val;
}

// Strips JSON whitespace outside strings, giving the array's JSON.stringify text.
function compact(s: string, a1: number, a2: number): string {
  let out = '';
  let i = a1;
  while (i < a2) {
    const c = s.charCodeAt(i);
    if (c === 34) {
      const end = skipString(s, i + 1, a2);
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (c === 32 || c === 10 || c === 13 || c === 9) {
      i++;
      continue;
    }
    out += s[i];
    i++;
  }
  return out;
}

function text(v: Val): string {
  if (v.d !== null) return v.d;
  const raw = v.s.slice(v.a1, v.a2);
  let out: string;
  if (v.k === 0) out = raw.indexOf('\\') < 0 ? raw : decodeString(v.s, v.a1 - 1);
  else if (v.k === 2) out = compact(v.s, v.a1, v.a2);
  else out = raw;
  v.d = out;
  return out;
}

// A field is quoted exactly when it holds a comma, a quote, LF or CR.
function needsQuote(t: string): boolean {
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 44 || c === 34 || c === 10 || c === 13) return true;
  }
  return false;
}

function csvField(t: string): string {
  return needsQuote(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

function processFile(s: string): string {
  const n = s.length;
  const rows: Field[][] = [];
  const byName = new Map<string, number>();

  let i = skipWs(s, 0, n);
  if (i < n && s.charCodeAt(i) === 91) i = skipWs(s, i + 1, n);
  while (i < n && s.charCodeAt(i) !== 93) {
    // i is at the row's '{'
    const fields: Field[] = [];
    const stack: string[] = [];
    let prefix = '';
    let depth = 1;
    i = skipWs(s, i + 1, n);
    while (i < n) {
      if (s.charCodeAt(i) === 125) {
        i++;
        if (--depth === 0) break;
        prefix = stack.pop() as string;
        i = skipWs(s, i, n);
        if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
        continue;
      }
      const ke = skipString(s, i + 1, n);
      const name = prefix + decodeString(s, i);
      i = skipWs(s, ke, n);
      i = skipWs(s, i + 1, n); // past ':'
      const c = s.charCodeAt(i);
      if (c === 123) {
        stack.push(prefix);
        prefix = name + '.';
        depth++;
        i = skipWs(s, i + 1, n);
        continue;
      }
      let val: Val;
      if (c === 91) {
        const end = skipArray(s, i + 1, n);
        val = { k: 2, s, a1: i, a2: end, d: null };
        i = end;
      } else if (c === 34) {
        const end = skipString(s, i + 1, n);
        val = { k: 0, s, a1: i + 1, a2: end - 1, d: null };
        i = end;
      } else {
        const end = skipScalar(s, i, n);
        // null names its column but writes an empty cell
        val = c === 110 ? { k: 3, s, a1: i, a2: end, d: '' } : { k: 1, s, a1: i, a2: end, d: null };
        i = end;
      }
      fields.push({ name, val });
      if (!byName.has(name)) byName.set(name, byName.size);
      i = skipWs(s, i, n);
      if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
    }
    rows.push(fields);
    i = skipWs(s, i, n);
    if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
  }

  const names = [...byName.keys()].sort();
  const col = new Map<string, number>();
  for (let k = 0; k < names.length; k++) col.set(names[k], k);
  const width = names.length;

  const parts: string[] = [];
  for (let k = 0; k < width; k++) {
    if (k !== 0) parts.push(',');
    parts.push(csvField(names[k]));
  }
  parts.push('\n');

  const cells: (string | null)[] = new Array(width).fill(null);
  const commas: string[] = new Array(width + 1);
  commas[0] = '';
  for (let k = 1; k <= width; k++) commas[k] = commas[k - 1] + ',';
  const touched: number[] = [];
  // A row with no fields is all empty cells: width-1 separators and nothing else.
  const emptyRow = (width > 0 ? commas[width - 1] : '') + '\n';
  for (const fields of rows) {
    for (const f of fields) {
      const r = col.get(f.name) as number;
      if (cells[r] === null) touched.push(r);
      const t = text(f.val);
      cells[r] = needsQuote(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    }
    touched.sort((a, b) => a - b);
    if (touched.length === 0) {
      parts.push(emptyRow);
      continue;
    }
    const r0 = touched[0];
    let line = commas[r0] + cells[r0];
    cells[r0] = null;
    let prev = r0;
    for (let q = 1; q < touched.length; q++) {
      const r = touched[q];
      line += commas[r - prev] + cells[r];
      cells[r] = null;
      prev = r;
    }
    parts.push(line + commas[width - 1 - prev] + '\n');
    touched.length = 0;
  }
  return parts.join('');
}

function main(): void {
  const names = readdirSync(inDir);
  for (const name of names) {
    if (!name.endsWith('.in')) continue;
    const s = readFileSync(join(inDir, name), 'utf8');
    writeFileSync(join(outDir, name.slice(0, -3) + '.out'), processFile(s));
  }
}

main();
