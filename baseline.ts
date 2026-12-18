import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

function processFile(s: string): string {
  const rows = JSON.parse(s) as Record<string, unknown>[];
  const flatRows: [string, unknown][][] = rows.map((o) => {
    const out: [string, unknown][] = [];
    const walk = (prefix: string, obj: Record<string, unknown>): void => {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        const name = prefix === '' ? k : prefix + '.' + k;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) walk(name, v as Record<string, unknown>);
        else out.push([name, v]);
      }
    };
    walk('', o);
    return out;
  });
  const names = [...new Set(flatRows.flat().map(([n]) => n))].sort();
  const q = (t: string): string => (/[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t);
  const cell = (v: unknown): string => v === null ? '' : Array.isArray(v) ? JSON.stringify(v) : typeof v === 'string' ? v : String(v);
  let out = names.map(q).join(',') + '\n';
  for (const r of flatRows) {
    const m = new Map(r);
    out += names.map((n) => (m.has(n) ? q(cell(m.get(n))) : '')).join(',') + '\n';
  }
  return out;
}

function main(): void {
  for (const name of readdirSync(inDir)) {
    if (!name.endsWith('.in')) continue;
    writeFileSync(join(outDir, name.slice(0, -3) + '.out'), processFile(readFileSync(join(inDir, name), 'utf8')));
  }
}

main();
