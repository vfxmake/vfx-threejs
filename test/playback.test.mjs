import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

const repository = fileURLToPath(new URL('../', import.meta.url));
const chrome = process.argv[2] || process.env.VFX_CHROME || process.env.CHROME_PATH ||
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined);
const temp = await mkdtemp(join(tmpdir(), 'vfx-threejs-demo-'));
const app = join(temp, 'app');
let server, browser;

function npm(cwd, ...args) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd, encoding: 'utf8',
  });
}

try {
  const [packed] = JSON.parse(npm(repository, 'pack', '--json', '--pack-destination', temp));
  assert(packed.files.some(file => file.path === 'src/index.js'));
  assert(!packed.files.some(file => file.path.startsWith('demo/')));
  await mkdir(app);
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'demo-consumer', private: true, type: 'module' }));
  npm(app, 'install', '--prefer-offline', '--no-audit', '--no-fund', '--ignore-scripts', join(temp, packed.filename));
  for (const [dependency, version] of Object.entries({
    three: '0.187.0', 'three.quarks': '0.18.0', 'quarks.core': '0.18.0',
  })) {
    const metadata = await readFile(join(app, 'node_modules', dependency, 'package.json'), 'utf8');
    assert.equal(JSON.parse(metadata).version, version);
  }
  await Promise.all(['index.html', 'main.js', 'scene.js', 'public'].map(name =>
    cp(join(repository, 'demo', name), join(app, name), { recursive: true })));
  // Resolve vfx-threejs from the installed tarball in this consumer, with no source alias.
  await build({ root: app, configFile: false, logLevel: 'error' });
  server = (await preview({
    root: app, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 },
  })).httpServer;
  browser = await chromium.launch({
    executablePath: chrome, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });

  const page = await browser.newPage();
  const errors = [];
  let zipRequests = 0;
  const origin = 'http://127.0.0.1:' + server.address().port;
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/effects/demo.zip' && response.ok()) zipRequests++;
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || url.startsWith('blob:' + origin + '/')) return route.continue();
    errors.push('Unexpected request: ' + url);
    return route.abort();
  });
  await page.addInitScript(() => {
    let seed = 601;
    Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    let handle = 0;
    let tick = 0;
    const pending = new Map();
    window.requestAnimationFrame = callback => {
      pending.set(++handle, callback);
      return handle;
    };
    window.cancelAnimationFrame = id => pending.delete(id);
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attributes) {
      return getContext.call(this, type, type === 'webgl2' && attributes
        ? { ...attributes, preserveDrawingBuffer: true } : attributes);
    };
    window.advanceFrames = async count => {
      for (let frame = 0; frame < count; frame++) {
        const callbacks = [...pending.values()];
        pending.clear();
        for (const callback of callbacks) callback(tick * 1000 / 120);
        tick++;
      }
      const gl = document.querySelector('canvas').getContext('webgl2');
      const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
      const rgba = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('Reading the WebGL canvas failed.');
      let colored = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] !== rgba[0] || rgba[i + 1] !== rgba[1] || rgba[i + 2] !== rgba[2]) colored++;
      }
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rgba));
      const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      return { colored, hash };
    };
  });
  await page.goto(origin);
  async function loaded() {
    try {
      await page.waitForFunction(() => !document.querySelector('#play').disabled &&
        document.querySelector('#status').textContent !== '正在加载', null, { polling: 50, timeout: 10000 });
    } catch (error) {
      const status = await page.locator('#status').textContent({ timeout: 1000 }).catch(() => '(missing)');
      throw new Error(`Demo did not finish loading. Status: ${status}. Browser errors: ${errors.join(' | ')}`, { cause: error });
    }
  }
  const frame = count => page.evaluate(count => window.advanceFrames(count), count);
  const click = id => page.locator('#' + id).dispatchEvent('click');
  await loaded();
  assert.equal(await page.locator('#status').textContent(), '');
  const empty = await frame(1);
  assert.equal(empty.colored, 0);
  const playing = await frame(60);
  assert(playing.colored > 100, 'The ZIP effect must render visible particles at 0.5 seconds.');
  await click('pause');
  assert.deepEqual(await frame(30), playing, 'Pause must hold the current rendered frame.');
  await click('resume');
  const resumed = await frame(30);
  assert(resumed.colored > 100);
  assert.notEqual(resumed.hash, playing.hash, 'Resume must advance the effect.');
  await click('stop');
  assert.deepEqual(await frame(1), empty, 'Stop must clear the particles from the scene.');
  await click('play');
  await loaded();
  assert.equal(await page.locator('#status').textContent(), '');
  assert((await frame(60)).colored > 100, 'The stopped effect can be played again.');
  assert.equal(zipRequests, 2);
  assert.deepEqual(errors, []);
  console.log(`Installed ${packed.filename}. Demo ZIP rendered ${playing.colored} pixels at 0.5 s. Pause, resume, stop, and replay passed.`);
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
