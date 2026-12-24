import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertGreen, finding, levels, playFiles } from './support/play.js';

/** Stands in for Unity's loader: a bar at once, the game (green) after `ms`, or never. */
const loader = (ms, outcome = "done({ name: 'instance' })") => `
  function createUnityInstance(canvas) {
    const pen = canvas.getContext('2d');
    pen.fillStyle = 'black'; pen.fillRect(0, 0, 960, 540);
    pen.fillStyle = 'white'; pen.fillRect(280, 262, 400, 20);
    return new Promise((done, fail) => ${
      ms === null ? '{}' : `setTimeout(() => { pen.fillStyle = 'lime'; pen.fillRect(0, 0, 960, 540); pen.fillStyle = 'blue'; pen.fillRect(0, 0, 200, 200); ${outcome}; }, ${ms})`
    });
  }`;

const page = (script) => `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden">
<canvas width="960" height="540" style="position:fixed;inset:0;width:100%;height:100%"></canvas>
<script>const canvas = document.querySelector('canvas');</script>${script}`;

const keep = "addEventListener('keydown', (e) => e.preventDefault())";

test('boot waits for Unity, on the desktop and the phone, and the page gets its instance', async () => {
  const result = await playFiles(
    {
      'loader.js': loader(5000),
      'index.html': page(`<script src="loader.js"></script>
        <script>createUnityInstance(canvas).then((it) => { console.log('got ' + it.name); ${keep}; });</script>`),
    },
    { mobile: true, timeoutMs: 45_000 },
  );
  assert.deepEqual(levels(result, 'boot', 'keys', 'mobile'), { boot: 'ok', keys: 'ok', mobile: 'ok' });
  await assertGreen(result, 'start');
  await assertGreen(result, 'mobile');
  assert.ok(result.log.includes('[log] got instance'));
});

test('a load Unity rejects is a fail, and stays an error of the page', async () => {
  const result = await playFiles({
    'loader.js': loader(500, "fail(new Error('out of memory'))"),
    // Added by script, as Unity's own template does.
    'index.html': page(`<script>
      const script = document.createElement('script');
      script.src = 'loader.js';
      script.onload = () => createUnityInstance(canvas);
      document.body.appendChild(script);
    </script>`),
  });
  assert.equal(finding(result, 'boot').level, 'fail');
  assert.match(finding(result, 'boot').text, /Unity.*out of memory/);
  assert.match(finding(result, 'page-error').text, /out of memory/);
  assert.equal(finding(result, 'keys').level, 'skip');
});

test('Unity still loading at the limit is a warn, and the loading bar is not judged', async () => {
  const result = await playFiles(
    {
      'loader.js': loader(null),
      'index.html': page('<script src="loader.js"></script><script>createUnityInstance(canvas);</script>'),
    },
    { mobile: true, timeoutMs: 16_000, steps: [{ click: [1, 1] }] },
  );
  assert.equal(finding(result, 'boot').level, 'warn');
  assert.match(finding(result, 'boot').text, /Unity was still loading/);
  for (const id of ['steps', 'focus', 'keys', 'wheel', 'fullscreen', 'mobile']) {
    assert.equal(finding(result, id).level, 'skip', id);
    assert.match(finding(result, id).text, /Unity was still loading/, id);
  }
});

test('a load that a click starts is waited for before focus and keys', async () => {
  const result = await playFiles(
    {
      'loader.js': loader(3000),
      'index.html': page(`<script src="loader.js"></script><script>
        canvas.getContext('2d').fillRect(0, 0, 200, 200);
        canvas.addEventListener('click', () => createUnityInstance(canvas).then(() => { ${keep}; }), { once: true });
      </script>`),
    },
    { steps: [{ click: [100, 100] }] },
  );
  assert.deepEqual(levels(result, 'boot', 'keys'), { boot: 'ok', keys: 'ok' });
});
