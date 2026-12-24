// Runs test/*.test.js only. A glob would depend on the shell, and Node 20 has none of its own.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tests = readdirSync(join(root, 'test'))
  .filter((name) => name.endsWith('.test.js'))
  .map((name) => join('test', name));
const flags = ['--import', './scripts/watchdog.js', '--test', '--test-concurrency=1'];
const run = spawnSync(process.execPath, [...flags, ...tests], { cwd: root, stdio: 'inherit' });
process.exit(run.status ?? 1);
