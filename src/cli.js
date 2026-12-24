#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Cancelled, checkBuild, DEFAULTS, parseSize } from './check.js';
import { clean, exitCode, formatJson, formatReport } from './report.js';

const HELP = `blondie-webcheck <folder|zip> [options]
blondie-webcheck mcp

Runs a web game build the way itch.io does and reports what will break.

  --size WxH        size of the game frame, from 100 to 4000 each way (default ${DEFAULTS.width}x${DEFAULTS.height})
  --steps file.json clicks and keys to play first: a JSON array of {"click": [x, y]}, {"key": "Space"},
                    {"wait": ms} and {"shot": "name"}
  --out dir         folder for the screenshots. Default: a new temp folder, which a later check deletes
                    after 7 days; --out keeps them
  --timeout sec     time for the whole run (default ${DEFAULTS.timeoutMs / 1000})
  --gpu             render on the graphics card instead of in software
  --no-mobile       skip the phone check
  --json            print the result as one JSON object
  --version, --help

The game is muted. Exit code: 0 no FAIL, 1 at least one FAIL, 2 could not run.
`;

const OPTIONS = {
  size: { type: 'string' },
  steps: { type: 'string' },
  out: { type: 'string' },
  timeout: { type: 'string' },
  gpu: { type: 'boolean' },
  'no-mobile': { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

export const version = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;

const SEE_HELP = 'See blondie-webcheck --help.';

function readArguments(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new Error(`${error.message.split(/\.\s|\n/)[0]}. ${SEE_HELP}`);
  }
  const { values, positionals } = parsed;
  if (values.help || values.version) return { values };
  if (positionals.length !== 1) throw new Error(`Give one build folder or ZIP. ${SEE_HELP}`);
  return { values, path: positionals[0] };
}

async function readSteps(file) {
  try {
    // Windows editors like to start a file with a byte order mark.
    const steps = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(steps)) throw new Error('it holds no array');
    return steps;
  } catch (error) {
    throw new Error(`Cannot read the steps file ${file} (${error.message}). Give a JSON file holding an array of steps.`);
  }
}

async function checkOptions(values) {
  const options = { gpu: values.gpu, mobile: !values['no-mobile'], outDir: values.out };
  if (values.size !== undefined) {
    try {
      Object.assign(options, parseSize(values.size));
    } catch (error) {
      throw new Error(`--size: ${error.message}`);
    }
  }
  if (values.timeout !== undefined) {
    const seconds = Number(values.timeout);
    if (!(seconds > 0 && seconds <= 3600)) throw new Error('--timeout takes a number of seconds, up to 3600.');
    options.timeoutMs = seconds * 1000;
  }
  if (values.steps !== undefined) options.steps = await readSteps(values.steps);
  return options;
}

/** Ends the program once the text is written, which into a pipe takes a while. */
function finish(code, stream, text) {
  const exit = () => process.exit(code);
  // A reader that has gone away is no reason to stay.
  stream.once('error', exit);
  stream.write(text, exit);
}

/**
 * The command. It ends the program itself, except as an MCP server.
 * @param {string[]} args
 * @param {{run?: typeof import('./run.js').runSite}} [stand] a stand-in for runSite, for tests
 */
export async function cli(args, { run } = {}) {
  if (args[0] === 'mcp' && args.length === 1) {
    const { serveMcp } = await import('./mcp.js');
    return serveMcp({ run });
  }
  const controller = new AbortController();
  let signalled;
  // Listened for from the start, so that Playwright leaves these to us and the temp files get removed.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => {
      // A second one does not wait.
      if (signalled) process.exit(signalled);
      signalled = code;
      controller.abort();
    });
  }
  try {
    const { values, path } = readArguments(args);
    if (values.help) return finish(0, process.stdout, HELP);
    if (values.version) return finish(0, process.stdout, `${version()}\n`);
    const options = await checkOptions(values);
    const result = await checkBuild(path, { ...options, signal: controller.signal, run });
    if (signalled) throw new Cancelled();
    const report = values.json ? formatJson(result) : formatReport(result, 6000, 'Use --json for all of them.');
    const end = () => finish(result.couldNotRun ? 2 : exitCode(result), process.stdout, `${report}\n`);
    if (!result.couldNotRun) return end();
    process.stderr.write(`blondie-webcheck: ${clean(result.couldNotRun)}\n`, end);
  } catch (error) {
    if (signalled) return finish(signalled, process.stderr, 'blondie-webcheck: interrupted.\n');
    const hint = /^No such folder or file/.test(error.message) ? '. Give the path of a build folder or ZIP.' : '';
    finish(2, process.stderr, `blondie-webcheck: ${clean(error.message)}${hint}\n`);
  }
}

// Through realpath on both sides: an installed command is often a link to this file.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  cli(process.argv.slice(2));
}
