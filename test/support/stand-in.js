/**
 * Stands in for runSite, so that no browser is started. Run as a program, it serves the MCP server or
 * the command with that stand-in:
 *   node stand-in.js mcp <times-file> [forever|nobrowser|misses]
 *   node stand-in.js cli <mode> <args for the command...>
 */
import { existsSync, readdirSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { launcher } from '../../src/browser.js';
import { siteFindings } from '../../src/findings.js';
import { cli } from '../../src/cli.js';
import { serveMcp } from '../../src/mcp.js';
import { runSite } from '../../src/run.js';
import { tempRoot } from '../../src/temp.js';

export const nothing = { findings: [{ level: 'ok', id: 'boot', text: 'stand-in' }], shots: [], log: [] };

const modes = {
  /** More than a pipe holds, and something left behind that would keep the program alive. */
  many: async () => {
    // A reader slow to take the text: Windows would otherwise write into a pipe at once.
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (text, done) => (setTimeout(() => write(text, done), 300), false);
    setInterval(() => {}, 1000);
    const findings = Array.from({ length: 5000 }, (_, i) => ({ level: 'warn', id: `n${i}`, text: 'x'.repeat(100) }));
    return { ...nothing, findings };
  },
  /** The real run, on a machine where neither Chrome nor Edge starts. */
  nobrowser: (site, options) => {
    launcher.start = () => Promise.reject(new Error('not installed'));
    return runSite(site, options);
  },
  /** The real run, with a Ctrl+C once Chrome is up and the game has had time to load. */
  interrupted: (site, options) =>
    runSite(site, {
      ...options,
      onLaunch(browser) {
        options.onLaunch(browser);
        process.stderr.write(`${options.outDir}\n`);
        setTimeout(() => process.emit('SIGINT'), 1500);
      },
    }),
};

/** Presses Ctrl+C twice as soon as something is being unpacked. */
function twice() {
  const watch = setInterval(() => {
    const zip = existsSync(tempRoot()) && readdirSync(tempRoot()).find((name) => name.startsWith('zip-'));
    if (!zip || !existsSync(join(tempRoot(), zip, 'files', 'big.bin'))) return;
    clearInterval(watch);
    process.emit('SIGINT');
    process.emit('SIGINT');
  }, 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , kind, argument, ...rest] = process.argv;
  if (kind === 'mcp') {
    const [mode] = rest;
    await serveMcp({
      async run(site, options) {
        const { timeoutMs } = options;
        if (mode === 'nobrowser') return modes.nobrowser(site, options);
        if (mode === 'misses') {
          const misses = Array.from({ length: 20 }, (_, i) => ({ path: `sprite${i}.png`, kind: 'case', actual: `Sprite${i}.png` }));
          return { ...nothing, findings: siteFindings({ misses, errors: [] }) };
        }
        const note = (what) => appendFile(argument, `${JSON.stringify({ what, at: Date.now(), timeoutMs })}\n`);
        await note('start');
        await sleep(mode === 'forever' ? 60_000 : 1500);
        await note('end');
        return nothing;
      },
    });
  } else {
    if (argument === 'twice') twice();
    await cli(rest, { run: modes[argument] });
  }
}
