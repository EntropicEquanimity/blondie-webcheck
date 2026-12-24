import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { lstat, rmdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkBuild } from '../src/check.js';
import { errorFindings, siteFindings } from '../src/findings.js';
import { formatJson, formatReport } from '../src/report.js';
import { staticChecks } from '../src/static-checks.js';
import { makeTemp, removeOld, removeTemp, system, tempRoot } from '../src/temp.js';
import { GOOD } from './support/builds.js';
import { makeZip } from './support/helpers.js';
import { nothing } from './support/stand-in.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('a real ZIP is read whatever fraction or size the time limit is', async () => {
  const zip = await makeZip(GOOD, { deflate: true });
  for (const timeoutMs of [4001, 33_333.3, 4000.7, 1e12, Infinity]) {
    let given;
    const result = await checkBuild(zip, {
      timeoutMs,
      run: async (site, options) => ((given = options.timeoutMs), nothing),
    });
    assert.equal(result.findings.find((each) => each.id === 'boot').text, 'stand-in', `${timeoutMs}`);
    assert.ok(Number.isInteger(given) && given > 0 && given < 2 ** 31 - 60_000, `${timeoutMs} gave ${given}`);
  }
});

const report = (findings, max) => formatReport({ name: 'game', findings, shots: [], log: [], seconds: 1 }, max);
const json = (findings) => JSON.parse(formatJson({ name: 'game', findings, shots: [], log: [], seconds: 1 })).findings;

const long = (i) => `${'folder/'.repeat(30)}file${i}.png`;
const misses = Array.from({ length: 7 }, (_, i) => ({ path: long(i), kind: 'case', actual: long(i).toUpperCase() }));

test('with little room a long list shows its count and first three names; --json has every name', () => {
  const findings = siteFindings({ misses, errors: [] });
  const line = report(findings, 800).split('\n')[1];
  assert.match(line, /^FAIL path-case: 7 files with the wrong letter case/);
  for (const i of [0, 1, 2]) assert.match(line, new RegExp(`file${i}\\.png \\(the file is .*FILE${i}\\.PNG\\)`));
  assert.match(line, /; and 4 more$/);
  const [all] = json(findings);
  assert.deepEqual(Object.keys(all), ['level', 'id', 'text']);
  for (const i of misses.keys()) assert.ok(all.text.includes(long(i)) && all.text.includes(long(i).toUpperCase()), `${i}`);
});

test('grouped errors: the count first, three when room is short, all of them in --json', () => {
  const errors = new Map(Array.from({ length: 7 }, (_, i) => [`Error ${i} ${'e'.repeat(190)}`, i ? 1 : 3]));
  const findings = errorFindings({ pageErrors: errors, consoleErrors: errors, hints: new Set() });
  const lines = report(findings, 1500).split('\n');
  assert.match(lines[1], /^FAIL page-error: 7 uncaught errors: Error 0 e+ \(x3\); Error 1 .*Error 2 .*; and 4 more$/);
  assert.match(lines[2], /^WARN console-error: 7 errors logged to the console: .*Error 2 .*; and 4 more$/);
  for (const each of json(findings)) assert.match(each.text, /Error 6 /);
  const one = errorFindings({ pageErrors: new Map([['boom', 1]]), consoleErrors: new Map(), hints: new Set() });
  assert.equal(report(one).split('\n')[1], 'FAIL page-error: 1 uncaught error: boom');
});

test('files over a limit: the count first, and every one in --json', () => {
  const deep = (i) => `${'folder/'.repeat(40)}file${i}.png`;
  const upload = Array.from({ length: 7 }, (_, i) => ({ path: deep(i), size: 300_000_000 }));
  const checks = staticChecks({ files: new Map(), upload });
  for (const id of ['file-size', 'path-length']) {
    const found = checks.filter((each) => each.id === id);
    assert.match(report(found, 500), new RegExp(`FAIL ${id}: 7 (files over|paths over).*file2\\.png.*, and 4 more`), id);
    assert.ok(json(found)[0].text.includes(deep(6)), id);
  }
});

const wrong = (kind, count) =>
  Array.from({ length: count }, (_, i) => ({ path: `${kind}/sprite${i}.png`, kind, actual: kind === 'case' ? `${kind}/Sprite${i}.png` : undefined }));
/** How many names a line shows, and how many it says are left out. */
const shown = (line) => ({ named: line.match(/sprite\d+\.png(?! is)/g)?.length ?? 0, more: Number(/and (\d+) more$/.exec(line)?.[1] ?? 0) });
const lineOf = (text, id) => text.split('\n').find((line) => line.includes(` ${id}: `));

test('a long list is shown whole when the report has room', () => {
  const findings = siteFindings({ misses: wrong('case', 20), errors: [] });
  const line = lineOf(report(findings), 'path-case');
  for (let i = 0; i < 20; i++) assert.ok(line.includes(`case/sprite${i}.png (the file is case/Sprite${i}.png)`), `${i}`);
  assert.doesNotMatch(line, /more$/);
});

test('a list too long for the report fills it and counts the rest', () => {
  const findings = siteFindings({ misses: wrong('absolute', 2000), errors: [] });
  const text = report(findings);
  const { named, more } = shown(lineOf(text, 'path-absolute'));
  assert.ok(text.length <= 6000 && text.length > 5900, `${text.length}`);
  assert.equal(named + more, 2000);
  assert.ok(named > 200, `${named}`);
});

test('long lists share the room: every finding stays, FAIL lists grow before WARN lists', () => {
  const misses = [...wrong('case', 500), ...wrong('absolute', 500), ...wrong('missing', 500)];
  const others = Array.from({ length: 10 }, (_, i) => ({ level: 'ok', id: `ok${i}`, text: 'fine' }));
  const text = report([...siteFindings({ misses, errors: [] }), ...others]);
  assert.ok(text.length <= 6000, `${text.length}`);
  assert.doesNotMatch(text, /more_available/);
  for (let i = 0; i < 10; i++) assert.ok(lineOf(text, `ok${i}`), `ok${i}`);
  const [caseList, absoluteList, missing] = ['path-case', 'path-absolute', 'path-missing'].map((id) => shown(lineOf(text, id)));
  assert.ok(caseList.named > 30 && absoluteList.named > 30, `${caseList.named}, ${absoluteList.named}`);
  assert.equal(missing.more, 497);
});

test('a WARN list grows into what the FAIL lists leave', () => {
  const misses = [...wrong('case', 5), ...wrong('missing', 30)];
  const text = report(siteFindings({ misses, errors: [] }));
  assert.equal(shown(lineOf(text, 'path-case')).more, 0);
  assert.equal(shown(lineOf(text, 'path-missing')).more, 0);
});

/** Stands in for what the platform says until the test ends: who we are, and what is at a path. */
function stand(t, uid, info) {
  const real = { ...system };
  t.after(() => Object.assign(system, real));
  system.uid = () => uid;
  const made = tempRoot();
  // The folder made under the stood-in user id.
  if (uid !== undefined) t.after(() => rmdir(made).catch(() => {}));
  if (info) system.lstat = async () => ({ isDirectory: () => info.folder, uid: info.owner, mtimeMs: 0 });
}

test('on POSIX the temp folder carries the user id', async (t) => {
  stand(t, 4242, { folder: true, owner: 4242 });
  assert.equal(basename(tempRoot()), 'blondie-webcheck-4242');
  const dir = await makeTemp('run');
  t.after(() => removeTemp(dir));
  assert.equal(dirname(dir), tempRoot());
});

test('on Windows the temp folder is as it was', (t) => {
  stand(t, undefined);
  assert.equal(tempRoot(), join(tmpdir(), 'blondie-webcheck'));
});

for (const [name, info] of [
  ['owned by someone else', { folder: true, owner: 1 }],
  ['a link or a file', { folder: false, owner: 4242 }],
]) {
  test(`a temp folder that is ${name} is not used and not cleaned`, async (t) => {
    stand(t, 4242, info);
    const dir = await makeTemp('zip');
    t.after(() => removeTemp(dir));
    assert.equal(dirname(dir), tmpdir());
    assert.ok((await lstat(dir)).isDirectory());
    await utimes(dir, new Date(0), new Date(0));
    await removeOld();
    assert.ok(existsSync(dir));
  });
}

test('--help and the MCP description say that pictures are deleted after 7 days', async (t) => {
  const help = await new Promise((done) => execFile(process.execPath, [CLI, '--help'], (error, out) => done(out)));
  assert.match(help, /7 days/);
  assert.match(help, /--out keeps/);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'] }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.match(tools[0].description, /7 days.*copy/s);
});
