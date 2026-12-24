import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** @typedef {import('./build.js').Build} Build */
/** @typedef {{path: string, kind: 'case'|'absolute'|'outside'|'missing', actual?: string}} Miss */
/** @typedef {{path: string, message: string}} ServeError a request the server failed on */
/** @typedef {{pageUrl: string, gameUrl: string, misses: Miss[], errors: ServeError[], close(): Promise<void>}} Site */

/** Opening a file to serve. Tests stand in for it. */
export const disk = { open };

const GAME_ROOT = '/html/1/';
// Between a page's headers and its body. Chrome makes the frame's new document at the headers and gives it
// the phone's screen a moment later; a page sent whole can start on the wrong screen.
const PAGE_GAP_MS = 200;
// What a browser that stops listening causes; not the server's failure.
const HANG_UPS = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_UNABLE_TO_PIPE',
  'ERR_STREAM_DESTROYED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
]);

const TYPES = new Map(Object.entries({
  htm: 'text/html',
  html: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  wasm: 'application/wasm',
  txt: 'text/plain',
  xml: 'application/xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
}));

/**
 * Two sites, so that Chrome treats the game as framed from elsewhere, as on itch.io:
 * the page on localhost and the game on 127.0.0.1.
 * @param {Build} build
 * @param {{width: number, height: number}} size of the frame
 * @returns {Promise<Site>}
 */
export async function startServers(build, size) {
  const misses = [];
  const errors = [];
  const game = await listen(gameHandler(build.files, misses), errors);
  const gameUrl = `http://127.0.0.1:${game.port}${GAME_ROOT}index.html`;
  const page = await listen(pageHandler(gameUrl, size), errors).catch(async (error) => {
    await game.close();
    throw error;
  });
  return {
    pageUrl: `http://localhost:${page.port}/`,
    gameUrl,
    misses,
    errors,
    async close() {
      await Promise.all([page.close(), game.close()]);
    },
  };
}

async function listen(handle, errors) {
  const responses = new Set();
  const files = new Set();
  const opening = new Set();
  let closing = false;
  // Every file a handler opens goes through here, so that close() can shut it.
  function openFile(path) {
    const opened = (async () => {
      const file = { handle: await disk.open(path), stream: undefined };
      // Too late to be served: shut here, since close() has gone on to the files it knows.
      if (closing) await file.handle.close();
      else {
        files.add(file);
        file.handle.once('close', () => files.delete(file));
      }
      return file;
    })();
    opening.add(opened);
    const done = () => opening.delete(opened);
    opened.then(done, done);
    return opened;
  }
  const server = createServer(async (request, response) => {
    responses.add(response);
    response.once('close', () => responses.delete(response));
    // Not parsed as a URL: that would resolve dot segments before the lookup.
    const [path, query] = request.url.split('?');
    try {
      if (path === '/favicon.ico') response.writeHead(204).end();
      else if (request.method !== 'GET' && request.method !== 'HEAD') response.writeHead(405).end();
      else await handle(path, query, request, response, openFile);
    } catch (error) {
      if (!closing && !HANG_UPS.has(error.code)) {
        errors.push({ path: error.file ?? path, message: error.message });
      }
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    port: server.address().port,
    async close() {
      closing = true;
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      // A response queued behind a stalled one has no connection yet and never
      // finishes, so nothing here waits for the responses themselves.
      for (const response of responses) response.destroy();
      // No file may stay open when the build's temp folder is removed.
      await Promise.allSettled(opening);
      await Promise.all(
        [...files].map(({ handle, stream }) => {
          stream?.destroy();
          return handle.close();
        }),
      );
      await closed;
    },
  };
}

function pageHandler(gameUrl, size) {
  return (path, query, request, response) => {
    if (path !== '/') {
      response.writeHead(404).end();
      return;
    }
    const asked = new URLSearchParams(query);
    const pixels = (name, fallback) => (/^[1-9]\d{0,4}$/.test(asked.get(name)) ? asked.get(name) : fallback);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>webcheck</title>
<style>body { margin: 0; height: 3000px } iframe { display: block; border: 0 }</style>
<iframe id="game" src="${gameUrl}" width="${pixels('w', size.width)}" height="${pixels('h', size.height)}" allow="autoplay; fullscreen; gamepad"></iframe>
`);
  };
}

function gameHandler(files, misses) {
  const otherCase = new Map([...files.keys()].map((key) => [key.toLowerCase(), key]));
  const actualName = (key) => (files.has(key) ? key : otherCase.get(key.toLowerCase()));
  const seen = new Set();

  function record(path, kind, actual) {
    if (seen.has(path)) return;
    seen.add(path);
    misses.push(actual ? { path, kind, actual } : { path, kind });
  }

  return async (rawPath, query, request, response, openFile) => {
    let path;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!path.startsWith(GAME_ROOT)) {
      // Under /html/ the path was relative and climbed out of the game folder.
      if (path.startsWith('/html/')) record(path, 'outside');
      else record(path, 'absolute', actualName(path.slice(1)));
      response.writeHead(403).end();
      return;
    }
    const key = path.slice(GAME_ROOT.length) || 'index.html';
    const file = files.get(key);
    if (!file) {
      const actual = actualName(key);
      record(key, actual ? 'case' : 'missing', actual);
      response.writeHead(403).end();
      return;
    }
    try {
      await sendFile(key, await openFile(file.abs), file.size, request, response);
    } catch (error) {
      error.file = key;
      throw error;
    }
  };
}

async function sendFile(key, file, size, request, response) {
  try {
    const encoding = /\.br$/i.test(key) ? 'br' : (await isGzip(file.handle)) ? 'gzip' : undefined;
    const extension = extname(key.replace(/\.(gz|br)$/i, '')).slice(1).toLowerCase();
    const headers = { 'content-type': TYPES.get(extension) ?? 'application/octet-stream' };
    let status = 200;
    let part = { start: 0, end: size - 1 };
    if (encoding) {
      headers['content-encoding'] = encoding;
    } else {
      headers['accept-ranges'] = 'bytes';
      const range = parseRange(request.headers.range, size);
      if (range === null) {
        response.writeHead(416, { 'content-range': `bytes */${size}` }).end();
        return;
      }
      if (range) {
        status = 206;
        part = range;
        headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
      }
    }
    const length = part.end - part.start + 1;
    headers['content-length'] = length;
    response.writeHead(status, headers);
    if (request.method === 'HEAD' || length === 0) {
      response.end();
      return;
    }
    if (headers['content-type'] === 'text/html') {
      response.flushHeaders();
      await sleep(PAGE_GAP_MS);
    }
    file.stream = file.handle.createReadStream(part);
    await pipeline(file.stream, response);
  } finally {
    // The stream closes the handle itself.
    if (!file.stream) await file.handle.close();
  }
}

async function isGzip(handle) {
  const { bytesRead, buffer } = await handle.read(Buffer.alloc(2), 0, 2, 0);
  return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/**
 * One byte range. undefined: send the whole file (no header, or one this does not read).
 * null: nothing of the file is in the range.
 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return undefined;
  const [, first, last] = match;
  if (!first) {
    const length = Math.min(Number(last), size);
    return length ? { start: size - length, end: size - 1 } : null;
  }
  const start = Number(first);
  if (last && Number(last) < start) return undefined;
  if (start >= size) return null;
  return { start, end: last ? Math.min(Number(last), size - 1) : size - 1 };
}
