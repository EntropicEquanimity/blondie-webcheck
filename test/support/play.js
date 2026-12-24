import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launch, shutDown } from '../../src/browser.js';
import { openBuild } from '../../src/build.js';
import { runSite } from '../../src/run.js';
import { startServers } from '../../src/serve.js';
import { makeBuild } from './helpers.js';

export const size = { width: 960, height: 540 };

/** Runs a build of these files, without the phone unless asked for. */
export async function playFiles(files, options = {}) {
  const build = await openBuild(await makeBuild(files));
  const site = await startServers(build, size);
  try {
    const outDir = await makeBuild({});
    return await runSite(site, { ...size, timeoutMs: 30_000, mobile: false, outDir, ...options });
  } finally {
    await site.close();
    await build.close();
  }
}

export const finding = (result, id) => {
  const found = result.findings.find((f) => f.id === id);
  assert.ok(found, `no ${id} among ${result.findings.map((f) => `${f.level}:${f.id}`).join(', ')}`);
  return found;
};
export const levels = (result, ...names) =>
  Object.fromEntries(names.map((name) => [name, finding(result, name).level]));

/** The colour of the middle of one of the run's pictures. */
export async function middle(result, name) {
  const shot = result.shots.find((s) => s.name === name);
  assert.ok(shot, `no picture ${name}`);
  const browser = await launch();
  try {
    const page = await browser.newPage();
    return await page.evaluate(async (data) => {
      const image = new Image();
      image.src = data;
      await image.decode();
      const pen = new OffscreenCanvas(image.width, image.height).getContext('2d');
      pen.drawImage(image, 0, 0);
      return [...pen.getImageData(image.width / 2, image.height / 2, 1, 1).data];
    }, `data:image/jpeg;base64,${(await readFile(shot.file)).toString('base64')}`);
  } finally {
    await shutDown(browser, 5000);
  }
}

export async function assertGreen(result, name) {
  const [red, green, blue] = await middle(result, name);
  assert.ok(green > 200 && red < 80 && blue < 80, `${name}: ${[red, green, blue]}`);
}
