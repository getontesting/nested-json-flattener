process.env.MAKEFUN_INPUT_DIR = new URL("./in", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
process.env.MAKEFUN_OUTPUT_DIR = new URL("./out", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
// Times main.ts's processFile in-process on the practice input: 2 warmups, then 7 timed runs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const input = readFileSync(new URL('./in/p1-practice.in', import.meta.url), 'utf8');
const m = require("../main.ts");
const processFile = m.processFile;
if (!processFile) throw new Error("processFile is not exported");;
for (let i = 0; i < 2; i++) processFile(input);
const times = [];
for (let i = 0; i < 7; i++) {
  const t0 = process.hrtime.bigint();
  processFile(input);
  times.push(Number(process.hrtime.bigint() - t0) / 1e6);
}
times.sort((a, b) => a - b);
console.log(`median ${times[3].toFixed(1)} ms  min ${times[0].toFixed(1)}  max ${times[6].toFixed(1)}  out ${processFile(input).length} bytes`);
