import { openZip } from './zip.js';
import { loadEffectResources } from './runtime/load.mjs';
import { createReplayEffect } from './runtime/replay.mjs';
import { VfxRuntime } from './runtime/runtime.mjs';
import { VfxSceneCapture } from './runtime/scene-capture.mjs';
import { createStandardVfxAudio } from './runtime/standard-vfx-audio.mjs';

const simulationStep = 1 / 120;

function hasAudio(resources) {
  return resources.audio.size || [...resources.external.values()].some(hasAudio);
}

export class VfxPlayer {
  #controller = new AbortController();
  #capture = new VfxSceneCapture();
  #instances = new Set();
  #renderer;
  #scene;
  #camera;
  #collisionWorld;

  constructor({ renderer, scene, camera, collisionWorld }) {
    if (!renderer?.isWebGLRenderer || !scene?.isScene || !camera?.isCamera)
      throw new TypeError('VfxPlayer requires a Three.js WebGLRenderer, Scene, and Camera.');
    this.#renderer = renderer;
    this.#scene = scene;
    this.#camera = camera;
    this.#collisionWorld = collisionWorld;
  }

  async play(zip) {
    const { signal } = this.#controller;
    signal.throwIfAborted();
    const archive = await openZip(zip, signal);
    let resources, runtime, audio;
    try {
      resources = await loadEffectResources(archive, archive.entry, signal);
      signal.throwIfAborted();
      if (hasAudio(resources)) audio = createStandardVfxAudio();
      runtime = new VfxRuntime(createReplayEffect(resources), resources, { collisionWorld: this.#collisionWorld, audio });
      this.#scene.add(runtime);
      signal.throwIfAborted();
    } catch (error) {
      runtime?.dispose();
      resources?.dispose();
      audio?.dispose();
      throw error;
    } finally {
      archive.dispose();
    }

    const instance = {
      runtime, audio, elapsed: 0, state: 'playing',
      stop: () => {
        if (!this.#instances.delete(instance)) return;
        instance.state = 'stopped';
        runtime.dispose();
        resources.dispose();
        audio?.dispose();
      },
    };
    this.#instances.add(instance);
    return {
      object: runtime,
      warnings: [...resources.warnings],
      get state() { return instance.state; },
      pause() {
        if (instance.state !== 'playing') return;
        instance.state = 'paused';
        audio?.pause();
      },
      resume() {
        if (instance.state !== 'paused') return;
        instance.state = 'playing';
        audio?.resume();
      },
      stop: instance.stop,
    };
  }

  frame(deltaSeconds) {
    if (this.#controller.signal.aborted) return;
    if (!Number.isFinite(deltaSeconds) || deltaSeconds < 0)
      throw new TypeError('VfxPlayer.frame expects elapsed time in seconds.');
    const delta = Math.min(deltaSeconds, 0.25);
    const runtimes = [];
    for (const instance of this.#instances) {
      if (instance.state === 'playing') {
        instance.elapsed += delta;
        while (instance.elapsed + 1e-10 >= simulationStep) {
          instance.runtime.update(simulationStep);
          instance.elapsed -= simulationStep;
        }
      }
      instance.audio?.prepare(this.#camera);
      runtimes.push(instance.runtime);
    }
    this.#capture.render(this.#renderer, this.#scene, this.#camera, runtimes);
  }

  dispose() {
    if (this.#controller.signal.aborted) return;
    this.#controller.abort();
    for (const instance of this.#instances) instance.stop();
    this.#capture.dispose();
  }
}
