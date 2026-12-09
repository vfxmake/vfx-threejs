# vfx-threejs

**English** · [简体中文](README.zh-CN.md)

Play converted particle effects from ZIP archives in a Three.js WebGL scene. `VfxPlayer` loads the archive in the browser, runs the Quarks simulation, and draws the effect alongside the rest of your scene.

[npm package](https://www.npmjs.com/package/vfx-threejs) · [Example code](demo/main.js) · [Sample ZIP](demo/public/effects/demo.zip)

## Quick start

Install the library in your Three.js project.

```sh
npm install vfx-threejs
```

The package shares Three.js with your application through an exact peer dependency on `three@0.187.0`. Use a `WebGLRenderer`, `Scene`, and `Camera` from that installation.

Copy the [sample ZIP](demo/public/effects/demo.zip) to your project's static assets so it is served at `/effects/demo.zip`. Then use your existing Three.js objects.

```js
import { VfxPlayer } from 'vfx-threejs';

const player = new VfxPlayer({ renderer, scene, camera });
const effect = await player.play('/effects/demo.zip');

let previousMs;
renderer.setAnimationLoop(nowMs => {
  player.frame((nowMs - (previousMs ?? nowMs)) / 1000);
  previousMs = nowMs;
});
```

If your application already has a render loop, call `player.frame(deltaSeconds)` as its scene render step. It advances every playing effect and renders the scene. Call `player.play()` again to add another instance.

## Playback API

| API | Behavior |
| --- | --- |
| `new VfxPlayer({ renderer, scene, camera })` | Connect a player to your Three.js scene. |
| `await player.play(zip)` | Start an effect from a URL, browser `File`, or `Blob`. Returns an instance handle. |
| `player.frame(deltaSeconds)` | Advance playback and render. Pass elapsed time in seconds once per frame. |
| `effect.pause()` / `effect.resume()` | Pause one instance in place or resume from the same point. |
| `effect.stop()` | Remove one instance from the scene and release its resources. |
| `effect.object` | The Three.js group for positioning, rotating, and scaling the effect. |
| `effect.state` / `effect.warnings` | Read the current playback state or diagnostics about packaged dependencies. |
| `player.dispose()` | Cancel pending loads, stop all instances, and release player resources. Your application owns its renderer and scene. |

## Effect ZIP format

Each archive contains a Quarks effect and its materials as JSON, plus the resources they reference. Meshes can use binary VFXB or legacy JSON. A root `manifest.json` can specify the effect entry, for example `{"entry":"effect/effect.quarks.json"}`. The default entry is `effect.quarks.json` at the ZIP root or inside a single top-level wrapper directory.

Preserve the converter's relative paths for textures, materials, and meshes, including shared paths declared in `lgpkgResources`. A `standard-resources.json` file beside the effect entry maps its linked effects and audio to paths within the same archive. The [fountain sample](demo/public/effects/demo.zip) shows a manifest and a shared resource layout.

The browser fetches the ZIP and decodes textures using Blob URLs. For a cross-origin ZIP, configure CORS on the server that hosts it. If your site uses a Content Security Policy, allow `blob:` in its `img-src` directive.

## Run the demo locally

From a checkout, use Node.js 22.12 or later.

```sh
npm ci
npm run dev -- --open
```

The demo starts a particle fountain and provides Play, Pause, Resume, and Stop controls. The [demo directory](demo/) is available in the source repository.

## Development

- `src/zip.js` reads ZIP archives and resolves their packaged resources.
- `src/player.js` manages effect lifecycles, playback controls, and the render step.
- `src/runtime/` integrates Quarks 0.18.0 with Three.js, including materials and shaders that use scene color or depth.

```sh
npm test
```

The test installs the output of `npm pack` into a fresh project and verifies ZIP playback, pause, resume, stop, and replay in headless WebGL. Set `CHROME_PATH` to select a Chrome or Chromium executable.

## License

Starting with `0.1.1`, vfx-threejs is source-available under the [PolyForm Shield License 1.0.0](LICENSE). The license permits use, modification, and redistribution under its terms and restricts use in competing products or services.

The published npm release [`0.1.0`](https://www.npmjs.com/package/vfx-threejs/v/0.1.0) remains available under MIT.
