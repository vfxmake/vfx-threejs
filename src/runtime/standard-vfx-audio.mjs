import { Vector3 } from 'three';

export function createStandardVfxAudio() {
  const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  let context;
  let paused = false;
  const buffers = new WeakMap();
  const voices = new Set();
  const pending = new Set();
  const position = new Vector3();
  const direction = new Vector3();
  const up = new Vector3();
  function unlock() {
    if (!Audio || paused || !pending.size) return;
    context ??= new Audio();
    context.resume().then(() => {
      if (paused || context?.state !== 'running') return;
      for (const request of pending) request.start();
      pending.clear();
    }).catch(() => {});
  }
  function play(clip, settings, host) {
    if (!Audio || settings.enabled === false || settings.mute || settings.pitch <= 0) return;
    let source;
    let gain;
    let panner;
    let stereo;
    let direct;
    let spatial;
    const voice = {
      host,
      start() {
        const { frames, channels, sampleRate, bytes } = clip;
        let buffer = buffers.get(clip);
        if (!buffer) {
          buffer = context.createBuffer(channels, frames, sampleRate);
          const data = new DataView(bytes);
          for (let channel = 0; channel < channels; channel++) {
            const output = buffer.getChannelData(channel);
            for (let frame = 0; frame < frames; frame++)
              output[frame] = data.getFloat32((frame * channels + channel) * 4, true);
          }
          buffers.set(clip, buffer);
        }
        source = context.createBufferSource();
        source.buffer = buffer;
        source.loop = settings.loop;
        source.playbackRate.value = settings.pitch;
        gain = context.createGain();
        gain.gain.value = settings.volume;
        source.connect(gain);
        const blend = Math.min(1, Math.max(0, settings.spatialBlend ?? 0));
        if (blend > 0) {
          panner = context.createPanner();
          panner.refDistance = Math.max(.001, settings.minDistance);
          panner.maxDistance = Math.max(panner.refDistance, settings.maxDistance);
          panner.distanceModel = settings.rolloffMode === 1 ? 'linear' : 'inverse';
          spatial = context.createGain();
          spatial.gain.value = blend;
          gain.connect(spatial).connect(panner).connect(context.destination);
          voice.panner = panner;
        }
        if (blend < 1) {
          direct = context.createGain();
          direct.gain.value = 1 - blend;
          stereo = context.createStereoPanner();
          stereo.pan.value = settings.panStereo ?? 0;
          gain.connect(direct).connect(stereo).connect(context.destination);
        }
        voice.place();
        source.onended = finish;
        source.start();
      },
      place() {
        if (!panner) return;
        host.getWorldPosition(position);
        panner.positionX.value = position.x;
        panner.positionY.value = position.y;
        panner.positionZ.value = position.z;
      },
    };
    function finish() {
      if (stop.ended) return;
      stop.ended = true;
      pending.delete(voice);
      voices.delete(voice);
      for (const node of [source, gain, panner, stereo, direct, spatial]) node?.disconnect();
    }
    function stop() {
      if (!stop.ended) source?.stop();
      finish();
    }
    voice.stop = stop;
    voices.add(voice);
    if (!paused && context?.state === 'running') voice.start();
    else {
      // Queue finite playback for the first interaction and discard superseded repeats.
      for (const request of pending) if (request.host === host) request.stop();
      pending.add(voice);
      if (globalThis.navigator?.userActivation?.hasBeenActive) unlock();
    }
    return stop;
  }
  globalThis.addEventListener('pointerdown', unlock, true);
  globalThis.addEventListener('keydown', unlock, true);
  return {
    play,
    pause() {
      paused = true;
      context?.suspend().catch(() => {});
    },
    resume() {
      paused = false;
      if (pending.size) unlock();
      else context?.resume().catch(() => {});
    },
    prepare(camera) {
      if (!context || !voices.size || !camera) return;
      camera.getWorldPosition(position);
      camera.getWorldDirection(direction);
      up.set(0, 1, 0).transformDirection(camera.matrixWorld);
      const listener = context.listener;
      for (const [name, vector] of [['position', position], ['forward', direction], ['up', up]])
        for (const axis of ['X', 'Y', 'Z']) listener[name + axis].value = vector[axis.toLowerCase()];
      for (const voice of voices) voice.place();
    },
    dispose() {
      globalThis.removeEventListener('pointerdown', unlock, true);
      globalThis.removeEventListener('keydown', unlock, true);
      for (const voice of voices) voice.stop();
      if (context?.state !== 'closed') context?.close();
      context = undefined;
    },
  };
}
