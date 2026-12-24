import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { openBuild } from '../src/build.js';
import { disk, startServers } from '../src/serve.js';
import { makeBuild, makeZip } from './support/helpers.js';

async function serve(t, files, make = makeBuild) {
  const build = await openBuild(await make(files));
  const site = await startServers(build, { width: 960, height: 540 });
  t.after(async () => {
    await site.close();
    await build.close();
  });
  const get = (path, init) => fetch(new URL(path, site.gameUrl), init);
  return { build, site, get };
}

const INDEX = { 'index.html': '<p>game</p>' };

test('page frames the game from another site', async (t) => {
  const { site } = await serve(t, INDEX);
  assert.match(site.pageUrl, /^http:\/\/localhost:\d+\/$/);
  assert.match(site.gameUrl, /^http:\/\/127\.0\.0\.1:\d+\/html\/1\/index\.html$/);
  const html = await (await fetch(site.pageUrl)).text();
  assert.match(html, /height:\s*3000px/);
  assert.ok(html.includes(`src="${site.gameUrl}"`));
  assert.match(html, /<iframe id="game" [^>]*width="960" height="540"/);
  assert.ok(html.includes('allow="autoplay; fullscreen; gamepad"'));
});

test('the query string sets the frame size, and nonsense is ignored', async (t) => {
  const { site } = await serve(t, INDEX);
  const big = await (await fetch(`${site.pageUrl}?w=1920&h=1080`)).text();
  assert.match(big, /width="1920" height="1080"/);
  const bad = await (await fetch(`${site.pageUrl}?w=%22%3E&h=-1`)).text();
  assert.match(bad, /width="960" height="540"/);
});

test('game files are served, with or without a query, and the folder serves index.html', async (t) => {
  const { site, get } = await serve(t, { ...INDEX, 'sub/index.html': 'sub' });
  for (const path of [site.gameUrl, './', 'index.html?v=2']) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), 'text/html');
    assert.equal(await response.text(), '<p>game</p>');
  }
  assert.equal((await get('sub/')).status, 403);
  assert.deepEqual(site.misses, [{ path: 'sub/', kind: 'missing' }]);
});

// Chrome makes the frame's new document when the headers arrive, and can apply the phone's screen to it
// only after that. A page sent whole could run its first script before the screen is there.
test("a page's body follows its headers after a pause, other files at once", async (t) => {
  const { get } = await serve(t, { ...INDEX, 'game.js': 'run();' });
  const bodyAfter = async (path) => {
    const response = await get(path);
    const headers = performance.now();
    await response.arrayBuffer();
    return performance.now() - headers;
  };
  assert.ok((await bodyAfter('index.html')) >= 150);
  assert.ok((await bodyAfter('game.js')) < 100);
});

test('exact case only', async (t) => {
  const { site, get } = await serve(t, { ...INDEX, 'Art/Hero.png': 'png' });
  assert.equal((await get('art/hero.png')).status, 403);
  assert.equal((await get('art/hero.png?again')).status, 403);
  assert.deepEqual(site.misses, [{ path: 'art/hero.png', kind: 'case', actual: 'Art/Hero.png' }]);
});

test('absolute path', async (t) => {
  const { site, get } = await serve(t, { ...INDEX, 'app.js': 'x' });
  assert.equal((await get('/app.js')).status, 403);
  assert.equal((await get('/nothing.js')).status, 403);
  assert.deepEqual(site.misses, [
    { path: '/app.js', kind: 'absolute', actual: 'app.js' },
    { path: '/nothing.js', kind: 'absolute' },
  ]);
});

test('a path that climbs out of the game folder is outside, not absolute', async (t) => {
  const { site, get } = await serve(t, INDEX);
  assert.equal((await get('../x')).status, 403);
  assert.equal((await get('/html/1')).status, 403);
  assert.equal((await get('/x')).status, 403);
  assert.deepEqual(site.misses, [
    { path: '/html/x', kind: 'outside' },
    { path: '/html/1', kind: 'outside' },
    { path: '/x', kind: 'absolute' },
  ]);
});

test('a file the server cannot read answers 500 and is listed', async (t) => {
  const { build, site, get } = await serve(t, { ...INDEX, 'a.bin': 'x', 'b.js.br': 'x' });
  assert.deepEqual(site.errors, []);
  for (const name of ['a.bin', 'b.js.br']) {
    await rm(build.files.get(name).abs);
    assert.equal((await get(name)).status, 500, name);
  }
  assert.deepEqual(site.errors.map((e) => e.path), ['a.bin', 'b.js.br']);
  assert.match(site.errors[0].message, /ENOENT/);
});

test('a browser that hangs up mid-download is not an error', async (t) => {
  const { site } = await serve(t, { ...INDEX, 'big.bin': Buffer.alloc(20_000_000) });
  const socket = connect(Number(new URL(site.gameUrl).port), '127.0.0.1');
  await once(socket, 'connect');
  socket.write('GET /html/1/big.bin HTTP/1.1\r\nHost: x\r\n\r\n');
  await once(socket, 'data');
  socket.destroy();
  await sleep(200);
  assert.deepEqual(site.errors, []);
});

test('favicon answers 204 on both sites and is not a miss', async (t) => {
  const { site, get } = await serve(t, INDEX);
  assert.equal((await get('/favicon.ico')).status, 204);
  assert.equal((await fetch(new URL('/favicon.ico', site.pageUrl))).status, 204);
  assert.deepEqual(site.misses, []);
});

test('content types', async (t) => {
  const types = {
    'a.js': 'text/javascript',
    'a.MJS': 'text/javascript',
    'a.json': 'application/json',
    'a.wasm': 'application/wasm',
    'a.pck': 'application/octet-stream',
    'a.ogg': 'audio/ogg',
    'a.woff2': 'font/woff2',
    'a.svg': 'image/svg+xml',
    'a.jpeg': 'image/jpeg',
    'a.htm': 'text/html',
    'a.constructor': 'application/octet-stream',
    'a.unknown': 'application/octet-stream',
    noextension: 'application/octet-stream',
  };
  const files = Object.fromEntries(Object.keys(types).map((name) => [name, 'x']));
  const { get } = await serve(t, { ...INDEX, ...files });
  for (const [name, type] of Object.entries(types)) {
    assert.equal((await get(name)).headers.get('content-type'), type, name);
  }
});

test('gzip by content', async (t) => {
  const { get } = await serve(t, {
    ...INDEX,
    'a.wasm.gz': gzipSync('wasm'),
    'b.data.unityweb': gzipSync('data'),
    'x.framework.js.gz': gzipSync('js'),
    'plain.gz': 'not gzip',
  });
  for (const [name, body] of [['a.wasm.gz', 'wasm'], ['b.data.unityweb', 'data'], ['x.framework.js.gz', 'js']]) {
    const response = await get(name);
    assert.equal(response.headers.get('content-encoding'), 'gzip', name);
    assert.equal(await response.text(), body);
  }
  assert.equal((await get('a.wasm.gz')).headers.get('content-type'), 'application/wasm');
  assert.equal((await get('x.framework.js.gz')).headers.get('content-type'), 'text/javascript');
  assert.equal((await get('plain.gz')).headers.get('content-encoding'), null);
});

test('brotli by name', async (t) => {
  const { get } = await serve(t, {
    ...INDEX,
    'a.wasm.br': brotliCompressSync('wasm'),
    'b.wasm.unityweb': brotliCompressSync('wasm'),
  });
  const named = await get('a.wasm.br');
  assert.equal(named.headers.get('content-encoding'), 'br');
  assert.equal(named.headers.get('content-type'), 'application/wasm');
  assert.equal(await named.text(), 'wasm');
  assert.equal((await get('b.wasm.unityweb')).headers.get('content-encoding'), null);
});

test('odd names', async (t) => {
  const { get } = await serve(t, { ...INDEX, '美術/a b%.png': 'png' });
  const response = await get(`${encodeURIComponent('美術')}/a%20b%25.png`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'png');
  assert.equal((await get('%zz')).status, 400);
});

test('ZIP entries stored under other names on disk are served by their own names', async (t) => {
  const { get } = await serve(t, { ...INDEX, 'a.txt': 'lower', 'A.txt': 'upper' }, makeZip);
  assert.equal(await (await get('a.txt')).text(), 'lower');
  assert.equal(await (await get('A.txt')).text(), 'upper');
});

test('no escape', async (t) => {
  const { get } = await serve(t, INDEX);
  assert.equal((await get('/html/1/..%2f..%2fpackage.json')).status, 403);
  assert.equal((await get('%2e%2e%2f%2e%2e%2fpackage.json')).status, 403);
});

test('range', async (t) => {
  const { get } = await serve(t, { ...INDEX, 'a.bin': '0123456789', 'z.js.gz': gzipSync('zipped'), empty: '' });
  const range = (value, path = 'a.bin') => get(path, { headers: { range: value } });

  for (const [value, body, contentRange] of [
    ['bytes=0-3', '0123', 'bytes 0-3/10'],
    ['bytes=8-', '89', 'bytes 8-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=5-99', '56789', 'bytes 5-9/10'],
  ]) {
    const response = await range(value);
    assert.equal(response.status, 206, value);
    assert.equal(response.headers.get('content-range'), contentRange);
    assert.equal(response.headers.get('content-length'), String(body.length));
    assert.equal(await response.text(), body);
  }
  for (const [value, path] of [['bytes=10-', 'a.bin'], ['bytes=-0', 'a.bin'], ['bytes=0-', 'empty']]) {
    const response = await range(value, path);
    assert.equal(response.status, 416, value);
    assert.match(response.headers.get('content-range'), /^bytes \*\/(10|0)$/);
  }
  assert.equal((await range('bytes=3-1')).status, 200);
  const compressed = await range('bytes=0-3', 'z.js.gz');
  assert.equal(compressed.status, 200);
  assert.equal(await compressed.text(), 'zipped');
  const empty = await get('empty');
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), '');
});

test('HEAD gives the headers and no body, other methods are refused', async (t) => {
  const { get } = await serve(t, { ...INDEX, 'a.bin': '0123456789' });
  const head = await get('a.bin', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(await head.text(), '');
  assert.equal((await get('a.bin', { method: 'POST' })).status, 405);
});

test('close does not wait for connections the browser holds open', { timeout: 5000 }, async () => {
  const build = await openBuild(await makeBuild({ ...INDEX, 'big.bin': Buffer.alloc(20_000_000) }));
  const site = await startServers(build, { width: 960, height: 540 });
  const { port } = new URL(site.gameUrl);
  // One connection that has sent nothing, one that stopped reading halfway through a download.
  const idle = connect(Number(port), '127.0.0.1');
  const stalled = connect(Number(port), '127.0.0.1');
  for (const socket of [idle, stalled]) socket.on('error', () => {});
  await Promise.all([once(idle, 'connect'), once(stalled, 'connect')]);
  stalled.write('GET /html/1/big.bin HTTP/1.1\r\nHost: x\r\n\r\n');
  await once(stalled, 'data');
  stalled.pause();

  await site.close();
  await assert.rejects(fetch(site.gameUrl));
  idle.destroy();
  stalled.destroy();
  await build.close();
});

test('close does not hang on a second request queued behind a stalled one', { timeout: 5000 }, async () => {
  const build = await openBuild(await makeBuild({ ...INDEX, 'big.bin': Buffer.alloc(20_000_000) }));
  const site = await startServers(build, { width: 960, height: 540 });
  const socket = connect(Number(new URL(site.gameUrl).port), '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const request = 'GET /html/1/big.bin HTTP/1.1\r\nHost: x\r\n\r\n';
  socket.write(request + request);
  await once(socket, 'data');
  socket.pause();
  await sleep(200);

  await site.close();
  assert.deepEqual(site.errors, []);
  socket.destroy();
  await build.close();
});

test('close waits for a file that is still being opened, and closes it', { timeout: 5000 }, async (t) => {
  const real = disk.open;
  t.after(() => (disk.open = real));
  let handle;
  let asked;
  const opening = new Promise((done) => (asked = done));
  disk.open = async (path) => {
    asked();
    await sleep(300);
    return (handle = await real(path));
  };
  const build = await openBuild(await makeBuild(INDEX));
  const site = await startServers(build, { width: 960, height: 540 });
  const response = fetch(site.gameUrl).catch(() => {});
  await opening;

  await site.close();
  assert.ok(handle, 'close() resolved while the file was still being opened');
  assert.equal(handle.fd, -1);
  assert.deepEqual(site.errors, []);
  await response;
  await build.close();
});
