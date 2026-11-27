// Entry driver: reads the case list, answers each case on its own with
// run() from solve.js, and writes the answers back as one JSON array in
// the same order. MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the
// container mounts when running outside the sandbox.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Match the house baseline's runtime tuning: no incremental marking, set
// before solve.js loads so its work runs under the same setting.
setFlagsFromString('--no-incremental-marking');

const solveUrl = new URL('./solve.js', import.meta.url).href;
const { run } = (await import(solveUrl)) as { run: (input: unknown) => unknown };

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(inputDir, 'cases.json'), 'utf8')) as {
  id: string;
  input: unknown;
}[];

const answers: unknown[] = [];
for (const entry of cases) answers.push(run(entry.input));

writeFileSync(join(outputDir, 'answers.json'), JSON.stringify(answers));
