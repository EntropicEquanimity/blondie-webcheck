import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openBuild } from '../src/build.js';
import { runSite } from '../src/run.js';
import { startServers } from '../src/serve.js';
import { makeBuild } from './support/helpers.js';
import { assertGreen, finding, levels, playFiles, size } from './support/play.js';

const html = (body) => `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden">${body}`;
const paint = (canvas) => `
  ${canvas}.width = 960; ${canvas}.height = 540;
  const pen = ${canvas}.getContext('2d');
  pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
  pen.fillStyle = 'blue'; pen.fillRect(400, 200, 300, 300);`;
const whole = 'position:fixed;inset:0;width:100%;height:100%';
const sizes = (files, options) => playFiles(files, { mobile: true, timeoutMs: 40_000, ...options });

test('a canvas of a fixed size in a frame inside the game is measured', async () => {
  const result = await sizes({
    'index.html': html(`<iframe src="inner.html" style="${whole};border:0"></iframe>`),
    'inner.html': html(`<canvas style="margin:50px;width:900px;height:450px"></canvas><script>
      ${paint("document.querySelector('canvas')")}</script>`),
  });
  assert.deepEqual(levels(result, 'fullscreen', 'mobile'), { fullscreen: 'warn', mobile: 'warn' });
  assert.match(finding(result, 'fullscreen').text, /900x450/);
});

test('a canvas in an open shadow root is measured', async () => {
  const result = await sizes({
    'index.html': html(`<div></div><script>
      const root = document.querySelector('div').attachShadow({ mode: 'open' });
      root.innerHTML = '<canvas style="${whole}"></canvas>';
      ${paint("root.querySelector('canvas')")}</script>`),
  });
  assert.deepEqual(levels(result, 'fullscreen', 'mobile'), { fullscreen: 'ok', mobile: 'ok' });
  assert.doesNotMatch(finding(result, 'mobile').text, /touch/);
});

test('a closed shadow root cannot be measured, and is not called ok', async () => {
  const result = await sizes({
    'index.html': html(`<div></div><script>
      const root = document.querySelector('div').attachShadow({ mode: 'closed' });
      root.innerHTML = '<canvas style="${whole}"></canvas>';
      ${paint("root.querySelector('canvas')")}</script>`),
  });
  for (const id of ['fullscreen', 'mobile']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /closed shadow root/, id);
  }
});

test('nothing with a size cannot be measured', async () => {
  const result = await sizes({
    'index.html': '<!doctype html><body style="margin:0;height:100vh;background:linear-gradient(red,blue)">',
  });
  for (const id of ['fullscreen', 'mobile']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /no size/, id);
  }
});

test('the phone has three device pixels to a CSS pixel', async () => {
  const result = await sizes({
    'index.html': html(`<canvas style="${whole}"></canvas><script>
      ${paint("document.querySelector('canvas')")}
      if (devicePixelRatio === 3) { pen.fillStyle = 'lime'; pen.fillRect(200, 100, 560, 340); }</script>`),
  });
  await assertGreen(result, 'mobile');
});

test('content without a canvas in a frame that fills the game is measured inside it', async () => {
  const result = await sizes({
    'index.html': html(`<div style="${whole}"><iframe src="inner.html" style="${whole};border:0"></iframe></div>`),
    'inner.html': html('<div style="width:400px;height:300px;background:red">menu</div>'),
  });
  assert.equal(finding(result, 'fullscreen').level, 'warn');
  assert.match(finding(result, 'fullscreen').text, /400x300/);
});

/**
 * Runs the site with a page of its own, the same as the real one except that the phone's frame comes out
 * at 1200x600; `script` can then change it.
 */
async function withWrongPhoneFrame(files, script = '') {
  const build = await openBuild(await makeBuild(files));
  const site = await startServers(build, size);
  const page = createServer((request, response) => {
    const phone = request.url.includes('w=2532');
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><style>body { margin: 0; height: 3000px } iframe { display: block; border: 0 }</style>
      <iframe id="game" src="${site.gameUrl}" width="${phone ? 1200 : 960}" height="${phone ? 600 : 540}"></iframe>
      ${phone ? script : ''}`);
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  try {
    return await runSite(
      { ...site, pageUrl: `http://localhost:${page.address().port}/` },
      { ...size, timeoutMs: 40_000, outDir: await makeBuild({}) },
    );
  } finally {
    page.closeAllConnections();
    page.close();
    await site.close();
    await build.close();
  }
}

test('a phone screen that was not given is a skip, not a fault of the game', async () => {
  // Draws nothing on a screen narrower than a phone's, as the one given here is.
  const result = await withWrongPhoneFrame({
    'index.html': html(`<canvas style="${whole}"></canvas><script>
      if (!(innerWidth > 0 && innerWidth < 800)) { ${paint("document.querySelector('canvas')")} }</script>`),
  });
  const { level, text } = finding(result, 'mobile');
  assert.equal(level, 'skip');
  assert.match(text, /844x390 screen at density 3.*it saw/);
});

test('a phone screen that arrives late is waited for, and the game is loaded again with it', async () => {
  const result = await withWrongPhoneFrame(
    { 'index.html': html(`<canvas style="${whole}"></canvas><script>${paint("document.querySelector('canvas')")}</script>`) },
    `<script>setTimeout(() => Object.assign(document.getElementById('game'), { width: 2532, height: 1170 }), 3000);</script>`,
  );
  const { level, text } = finding(result, 'mobile');
  assert.equal(level, 'ok', text);
});
