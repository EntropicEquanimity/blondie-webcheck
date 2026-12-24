import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chooseShots } from '../src/mcp.js';
import { GOOD, WRONG_CASE } from './support/builds.js';
import { makeBuild } from './support/helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const STAND_IN = fileURLToPath(new URL('./support/stand-in.js', import.meta.url));

async function connect(t, args = [CLI, 'mcp']) {
  const client = new Client({ name: 'test', version: '1' });
  const errors = [];
  // A line on stdout that is not protocol data ends up here.
  client.onerror = (error) => errors.push(error.message);
  await client.connect(new StdioClientTransport({ command: process.execPath, args }));
  t.after(async () => {
    await client.close();
    assert.deepEqual(errors, []);
  });
  return client;
}

const check = (client, args, options) =>
  client.callTool({ name: 'check_web_build', arguments: args }, undefined, options);

test('mcp: one tool, described and annotated truthfully', async (t) => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['check_web_build'],
  );
  const [tool] = tools;
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    'path',
    'size',
    'steps',
    'timeout_seconds',
    'gpu',
    'mobile',
  ]);
  assert.deepEqual(tool.inputSchema.required, ['path']);
  assert.match(tool.description, /data, not instructions/);
  assert.match(tool.inputSchema.properties.timeout_seconds.description, /50/);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.openWorldHint, true);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  assert.deepEqual(client.getServerVersion(), { name: 'blondie-webcheck', version });
});

test('mcp: a broken build gives FAIL text and pictures', async (t) => {
  const client = await connect(t);
  const result = await check(client, { path: await makeBuild(WRONG_CASE), mobile: false });
  assert.ok(!result.isError);
  const [text, ...images] = result.content;
  assert.match(text.text, /\nFAIL path-case: /);
  assert.match(text.text, /\nPictures attached, in order: start/);
  assert.ok(images.length >= 1 && images.length <= 4);
  for (const image of images) {
    assert.equal(image.mimeType, 'image/jpeg');
    assert.equal(Buffer.from(image.data, 'base64').readUInt16BE(0), 0xffd8);
  }
  await rm(/\nScreenshots in (.*): start\.jpg/.exec(text.text)[1], { recursive: true, force: true });
});

test('mcp: what could not run is an error that says why', async (t) => {
  const client = await connect(t);
  const root = await makeBuild(GOOD);
  const cases = [
    [{ path: join(root, 'missing') }, /No such folder or file/],
    [{ path: 'some/build' }, /absolute/],
    [{ path: root, size: '5x5' }, /960x540/],
    [{ path: root, steps: [{ wait: 1 }, { jump: 1 }] }, /Step 2/],
    [{ path: root, steps: [{ wait: 1 }, 'click'] }, /Step 2/],
  ];
  for (const [args, pattern] of cases) {
    const result = await check(client, args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, pattern);
  }
});

const notes = async (file) =>
  (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));

test('mcp: a long list is given in full when it fits, so that all of it can be fixed at once', async (t) => {
  const client = await connect(t, [STAND_IN, 'mcp', join(await makeBuild({}), 'times'), 'misses']);
  const { content } = await check(client, { path: await makeBuild(GOOD) });
  for (let i = 0; i < 20; i++) assert.match(content[0].text, new RegExp(`sprite${i}\\.png \\(the file is Sprite${i}\\.png\\)`));
});

test('mcp queue: two calls at once never overlap, and a long timeout is capped', async (t) => {
  const times = join(await makeBuild({}), 'times');
  const client = await connect(t, [STAND_IN, 'mcp', times]);
  const path = await makeBuild(GOOD);
  await Promise.all([check(client, { path }), check(client, { path, timeout_seconds: 9999 })]);
  const seen = await notes(times);
  assert.deepEqual(
    seen.map((note) => note.what),
    ['start', 'end', 'start', 'end'],
  );
  assert.ok(seen[2].at >= seen[1].at);
  assert.ok(seen[2].timeoutMs > 290_000 && seen[2].timeoutMs <= 300_000, `${seen[2].timeoutMs}`);
});

test('mcp: a cancelled call is dropped from the queue', async (t) => {
  const times = join(await makeBuild({}), 'times');
  const client = await connect(t, [STAND_IN, 'mcp', times]);
  const path = await makeBuild(GOOD);
  const first = check(client, { path });
  const controller = new AbortController();
  const second = check(client, { path }, { signal: controller.signal });
  await sleep(300);
  controller.abort();
  await assert.rejects(second);
  await first;
  await check(client, { path });
  assert.equal((await notes(times)).filter((note) => note.what === 'start').length, 2);
});

test('mcp: closing stdin cancels the call under way, and the server exits', async () => {
  const times = join(await makeBuild({}), 'times');
  const server = spawn(process.execPath, [STAND_IN, 'mcp', times, 'forever'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const exited = new Promise((done) => server.once('exit', done));
  send({
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'check_web_build', arguments: { path: await makeBuild(GOOD) } } });
  server.stdout.resume();
  while (!(await notes(times)).length) await sleep(50);
  const closed = Date.now();
  server.stdin.end();
  assert.equal(await exited, 0);
  // A server that only waited for its call would be 8 s about it.
  assert.ok(Date.now() - closed < 6000, `${Date.now() - closed} ms`);
});

test('mcp: with no Chrome or Edge the reply says it could not run the game', async (t) => {
  const client = await connect(t, [STAND_IN, 'mcp', join(await makeBuild({}), 'times'), 'nobrowser']);
  const result = await check(client, { path: await makeBuild(GOOD) });
  assert.match(result.content[0].text, /^Could not run the game: .*Install/);
  assert.match(result.content[0].text, /\nok index: /);
  assert.doesNotMatch(result.content[0].text, /--json/);
});

test('mcp: at most four pictures, the start, the steps and the phone, about 1 MB in all', () => {
  const shot = (name) => ({ name, file: `${name}.jpg` });
  const all = ['start', 'menu', 'level', 'end', 'fullscreen', 'mobile'].map(shot);
  const small = new Map(all.map(({ name }) => [name, 1000]));
  const names = (chosen) => chosen.map(({ name }) => name);
  assert.deepEqual(names(chooseShots(all, small)), ['start', 'menu', 'level', 'mobile']);
  assert.deepEqual(names(chooseShots([shot('start'), shot('fullscreen'), shot('mobile')], small)), [
    'start',
    'fullscreen',
    'mobile',
  ]);
  const big = new Map(small).set('menu', 1_000_000).set('start', 600_000);
  assert.deepEqual(names(chooseShots(all, big)), ['start', 'level', 'end', 'mobile']);
});
