import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Nested JSON -> dotted CSV, tuned for speed.
//
// The input is valid JSON of a bounded shape (an array of objects, at most
// 4 MiB, 32 levels deep), so the text is parsed in one pass without building
// an object tree. Cells are kept as spans of the source text:
//   - a string with no backslash is its raw text (JSON escapes are a subset
//     of CSV quoting, so a raw span only ever needs its own quotes doubled);
//   - an escaped string is decoded once and the result cached;
//   - an array is compacted to its JSON.stringify text;
//   - numbers keep their span when it is already canonical, else the
//     canonical spelling is produced.
// Column names are interned once while parsing, sorted once at the end, and
// each row is emitted sparsely: only the columns it has are joined, with
// precomputed comma runs filling the gaps.
//
// Interning goes through a path trie: each path node maps a child's own key
// text to the child node, so a repeated field costs one short-string hash and
// no name concatenation. The dotted name is built only when a node is first
// created, and the column id is still resolved by that full name, so identity
// stays exactly "one column per dotted name".

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

function skipWs(s: string, i: number, n: number): number {
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 10 || c === 13 || c === 9) i++;
    else return i;
  }
  return i;
}

function hex4(s: string, i: number): number {
  let v = 0;
  for (let k = 0; k < 4; k++) {
    const c = s.charCodeAt(i + k);
    v = (v << 4) | (c <= 57 ? c - 48 : (c | 32) - 87);
  }
  return v;
}

// Decodes a JSON string body (the text between the quotes) in [a, b).
function decodeBody(s: string, a: number, b: number): string {
  let out = '';
  let seg = a;
  let i = a;
  while (i < b) {
    if (s.charCodeAt(i) === 92) {
      if (i > seg) out += s.slice(seg, i);
      const e = s.charCodeAt(i + 1);
      if (e === 117) {
        out += String.fromCharCode(hex4(s, i + 2));
        i += 6;
      } else {
        switch (e) {
          case 110: out += '\n'; break;
          case 116: out += '\t'; break;
          case 114: out += '\r'; break;
          case 98: out += '\b'; break;
          case 102: out += '\f'; break;
          default: out += s[i + 1];
        }
        i += 2;
      }
      seg = i;
    } else {
      i++;
    }
  }
  if (seg < b) out += s.slice(seg, b);
  return out;
}

// The CSV field: quoted exactly when it holds a comma, quote, LF or CR.
function csv(t: string): string {
  const q = t.indexOf('"');
  if (q < 0) {
    if (t.indexOf(',') < 0 && t.indexOf('\n') < 0 && t.indexOf('\r') < 0) return t;
    return '"' + t + '"';
  }
  let out = '"';
  let seg = 0;
  let i = q;
  while (i >= 0) {
    out += t.slice(seg, i) + '""';
    seg = i + 1;
    i = t.indexOf('"', seg);
  }
  return out + t.slice(seg) + '"';
}

// The length of the number's canonical spelling, when the token is already
// canonical (digits, an optional - and ., no e, no leading + or 0), so the
// common number needs no conversion at all; -1 when it must be converted.
function canonLen(tok: string): number {
  const n = tok.length;
  const c0 = tok.charCodeAt(0);
  let k = 0;
  if (c0 === 45) {
    k = 1;
    if (tok.charCodeAt(1) === 48) return -1;
  } else if (c0 === 48) {
    if (n > 1) return -1;
  }
  let dot = false;
  for (; k < n; k++) {
    const c = tok.charCodeAt(k);
    if (c >= 48 && c <= 57) continue;
    if (c === 46 && !dot) { dot = true; continue; }
    return -1;
  }
  return dot && tok.charCodeAt(n - 1) === 46 ? -1 : n;
}

// A number cell as JSON.stringify writes finite numbers (String); 1e2 -> 100.
function numCell(tok: string): string {
  const t = String(+tok);
  return t === tok ? tok : t;
}

interface Table {
  ids: number[];
  cells: string[];
  rowEnd: number[];
  names: string[];
  nameId: Map<string, number>;
}

function parseTable(s: string): Table {
  const n = s.length;
  const ids: number[] = [];
  const cells: string[] = [];
  const rowEnd: number[] = [];
  const names: string[] = [];
  const nameId = new Map<string, number>();
  // path trie: a node's children by key text, its dotted name, its column
  const nodeKids: (Map<string, number> | undefined)[] = [new Map()];
  const nodeName: string[] = [''];
  const nodeCol: number[] = [-1];
  const intern = (name: string): number => {
    const hit = nameId.get(name);
    if (hit !== undefined) return hit;
    const id = names.length;
    names.push(name);
    nameId.set(name, id);
    return id;
  };
  // The next backslash at or after a position, cached forward: spans are read
  // in order, so each backslash in the document is located once, not once per
  // string that asks (indexOf from a fresh start would rescan the tail).
  let bsAt = -1;
  let bsFrom = 0;
  const nextBs = (a: number): number => {
    if (bsFrom > a) { bsAt = -1; bsFrom = a; }
    if (bsAt < a) {
      bsAt = s.indexOf('\\', a);
      bsFrom = a;
    }
    return bsAt;
  };

  let i = skipWs(s, 0, n);
  if (i < n && s.charCodeAt(i) === 91) i = skipWs(s, i + 1, n);
  while (i < n && s.charCodeAt(i) !== 93) {
    // i is at the row's '{'
    const stack: number[] = [];
    let pathId = 0;
    let depth = 1;
    i = skipWs(s, i + 1, n);
    while (i < n) {
      if (s.charCodeAt(i) === 125) {
        i++;
        if (--depth === 0) break;
        pathId = stack.pop() as number;
        i = skipWs(s, i, n);
        if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
        continue;
      }
      // key
      const ks = i + 1;
      let j = ks;
      let esc = false;
      for (;;) {
        const c = s.charCodeAt(j);
        if (c === 34) break;
        if (c === 92) { esc = true; j += 2; } else j++;
      }
      const key = esc ? decodeBody(s, ks, j) : s.slice(ks, j);
      i = skipWs(s, j + 1, n);
      i = skipWs(s, i + 1, n); // past ':'
      // A string cell is read here, whole, before the branch below touches it.
      // Its raw span is kept unless it holds a backslash; a span whose
      // backslashes only escape quotes or backslashes is rebuilt from those
      // sites alone, and anything else is decoded in full. Not cached: values
      // repeat far less than keys do, and hashing a long decoded string for a
      // Map costs more than decoding.
      let cell = '';
      let cellReady = false;
      if (s.charCodeAt(i) === 34) {
        let k = s.indexOf('"', i + 1);
        for (;;) {
          let q = 0;
          let q0 = k - 1;
          while (q0 >= i + 1 && s.charCodeAt(q0) === 92) { q++; q0--; }
          if (q % 2 === 0) break;
          k = s.indexOf('"', k + 1);
        }
        const a = i + 1;
        if (nextBs(a) >= k) {
          cell = s.slice(a, k);
        } else {
          // When every backslash only escapes a quote or another backslash,
          // the span is rebuilt from those sites alone (copy the run between
          // them, then the escaped character), which skips scanning the rest;
          // anything else (a \u, \n, \t, \r, \b, \f) needs the full decoder.
          let z = nextBs(a);
          let simple = true;
          let seg = a;
          let out = '';
          while (z >= 0 && z < k) {
            const e = s.charCodeAt(z + 1);
            if (e !== 34 && e !== 92) { simple = false; break; }
            out += s.slice(seg, z) + s[z + 1];
            seg = z + 2;
            z = nextBs(seg);
          }
          if (simple) {
            cell = seg < k ? out + s.slice(seg, k) : out;
          } else {
            cell = decodeBody(s, a, k);
          }
        }
        i = k + 1;
        cellReady = true;
      }
      const pm = nodeKids[pathId] as Map<string, number>;
      let nid = pm.get(key);
      if (nid === undefined) {
        // An empty parent name means no prefix, exactly as the reference
        // builds it (`p ? p + '.' + k : k`), so {"":{"":1}} names one column "".
        const pn = nodeName[pathId];
        const name = pn === '' ? key : pn + '.' + key;
        nid = nodeName.length;
        nodeName.push(name);
        nodeCol.push(-1);
        nodeKids.push(undefined);
        pm.set(key, nid);
      }
      const c = s.charCodeAt(i);
      if (c === 123) {
        // a nested object is flattened away: it names no column itself
        stack.push(pathId);
        pathId = nid;
        if (nodeKids[nid] === undefined) nodeKids[nid] = new Map();
        depth++;
        i = skipWs(s, i + 1, n);
        continue;
      }
      let id = nodeCol[nid];
      if (id < 0) {
        id = intern(nodeName[nid]);
        nodeCol[nid] = id;
      }
      let cellStr: string;
      if (cellReady) {
        cellStr = csv(cell);
      } else if (c === 91) {
        // The span is scanned once, here: strings are stepped over whole, and
        // whitespace outside them is dropped as it goes, so the cell text is
        // the compact JSON.stringify form without a second walk. Quoting is
        // folded into the same pass: the cell is quoted when it holds a
        // comma, LF or CR, and a quote inside it (only ever from a string
        // element) is doubled as it is stepped over, so the finished span is
        // never walked again by csv().
        let d2 = 1;
        let k = i + 1;
        let out = '[';
        let seg = k;
        let quote = false;
        while (k < n) {
          const d = s.charCodeAt(k);
          if (d === 34) {
            // a string element: its own quotes are doubled in the CSV cell, and
            // an escaped quote inside is doubled as well
            k++;
            const qs = k;
            for (;;) {
              const e = s.charCodeAt(k);
              if (e === 34) break;
              if (e === 92) k += 2; else k++;
            }
            out += s.slice(seg, qs - 1) + '""';
            seg = qs;
            let q2 = s.indexOf('"', qs);
            while (q2 >= 0 && q2 < k) {
              out += s.slice(seg, q2) + '""';
              seg = q2 + 1;
              q2 = s.indexOf('"', seg + 1);
            }
            out += s.slice(seg, k) + '""';
            seg = k + 1;
            quote = true; // a cell holding a quote is always quoted
            k++;
            continue;
          }
          if (d === 91) d2++;
          else if (d === 93 && --d2 === 0) { k++; break; }
          else if (d === 32 || d === 10 || d === 13 || d === 9) {
            out += s.slice(seg, k);
            k++;
            seg = k;
            continue;
          } else if (d === 44) quote = true;
          k++;
        }
        out += s.slice(seg, k - 1) + ']';
        // A comma or line break can also hide inside a string element, and then
        // the outer loop never saw it; the no-quote case is the rare short one,
        // so that check is one bounded search over the finished text.
        if (!quote && (out.indexOf(',') >= 0 || out.indexOf('\n') >= 0 || out.indexOf('\r') >= 0)) quote = true;
        cellStr = quote ? '"' + out + '"' : out;
        i = k;
      } else if (c === 110) {
        // null: names its column, writes an empty cell
        while (i < n) {
          const d = s.charCodeAt(i);
          if (d === 44 || d === 125 || d === 93 || d === 32 || d === 10 || d === 13 || d === 9) break;
          i++;
        }
        cellStr = '';
      } else {
        let k = i;
        while (k < n) {
          const d = s.charCodeAt(k);
          if (d === 44 || d === 125 || d === 93 || d === 32 || d === 10 || d === 13 || d === 9) break;
          k++;
        }
        const tok = s.slice(i, k);
        const c0 = tok.charCodeAt(0);
        // true, false and canonical numbers pass through as written; only a
        // number that would spell differently goes through the conversion
        cellStr = (c0 >= 48 && c0 <= 57) || c0 === 45 ? (canonLen(tok) >= 0 ? tok : numCell(tok)) : tok;
        i = k;
      }
      ids.push(id);
      cells.push(cellStr);
      i = skipWs(s, i, n);
      if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
    }
    rowEnd.push(ids.length);
    i = skipWs(s, i, n);
    if (i < n && s.charCodeAt(i) === 44) i = skipWs(s, i + 1, n);
  }
  return { ids, cells, rowEnd, names, nameId };
}

function render(t: Table): string {
  const { ids, cells, rowEnd, names, nameId } = t;
  const width = names.length;
  const sortedNames = names.slice().sort();
  const remap = new Int32Array(width);
  for (let k = 0; k < width; k++) remap[nameId.get(sortedNames[k]) as number] = k;
  for (let k = 0; k < ids.length; k++) ids[k] = remap[ids[k]];
  let commasMax = 1;
  for (let r = 0; r < rowEnd.length; r++) {
    const gap = rowEnd[r] - (r ? rowEnd[r - 1] : 0);
    if (gap > commasMax) commasMax = gap;
  }
  if (width > commasMax) commasMax = width;
  const commas = ','.repeat(commasMax);
  let out = '';
  for (let k = 0; k < width; k++) {
    if (k !== 0) out += ',';
    out += csv(sortedNames[k]);
  }
  out += '\n';
  const slot: (string | undefined)[] = new Array(width);
  const touched: number[] = [];
  const emptyRow = width > 0 ? commas.slice(0, width - 1) + '\n' : '\n';
  let start = 0;
  for (let r = 0; r < rowEnd.length; r++) {
    const end = rowEnd[r];
    let sorted = true;
    for (let k = start; k < end; k++) {
      const id = ids[k];
      if (slot[id] === undefined) {
        touched.push(id);
        if (touched.length > 1 && id < touched[touched.length - 2]) sorted = false;
      }
      slot[id] = cells[k];
    }
    if (touched.length === 0) {
      out += emptyRow;
    } else {
      if (!sorted) touched.sort((a, b) => a - b);
      let line = commas.slice(0, touched[0]);
      let prev = touched[0];
      for (let q = 0; q < touched.length; q++) {
        const id = touched[q];
        if (q !== 0) line += commas.slice(0, id - prev);
        line += slot[id];
        slot[id] = undefined;
        prev = id;
      }
      out += line + commas.slice(0, width - 1 - prev) + '\n';
      touched.length = 0;
    }
    start = end;
  }
  return out;
}

function processFile(s: string): string {
  return render(parseTable(s));
}

function main(): void {
  const entries = readdirSync(inDir);
  for (const name of entries) {
    if (!name.endsWith('.in')) continue;
    const s = readFileSync(join(inDir, name), 'utf8');
    writeFileSync(join(outDir, name.slice(0, -3) + '.out'), processFile(s));
  }
}

main();
