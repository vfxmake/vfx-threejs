import { Quaternion, Vector4 } from 'three';
import { ConstantValue } from 'quarks.core';
import { unityRotation, unityVector } from './standard-vfx-camera.mjs';

const sourceStep = 1 / 50;
const epsilon = 1e-6;
const axes = ['x', 'y', 'z'];
const contains = (window, time) => time >= window.start - epsilon &&
  (time < window.end || (window.includeEnd && time <= window.end + epsilon));
const modulo = (value, length) => length > 0 ? value % length : 0;

function keyAt(keys, time) {
  if (!keys.length) return null;
  const index = keys.findIndex(key => key.time > time);
  if (index < 0) return [keys.at(-1), keys.at(-1), 0];
  if (index === 0) return [keys[0], keys[0], 0];
  const a = keys[index - 1];
  const b = keys[index];
  return [a, b, (time - a.time) / (b.time - a.time)];
}

function visible(node) {
  for (; node; node = node.parent) if (!node.visible) return false;
  return true;
}

export function sequenceController(config, context, host) {
  const sequence = config.data;
  const targets = config.bindings.map(context.node);
  const activationSource = context.node(config.activationSource);
  const activations = sequence.activation.map(track => ({
    track, target: targets[track.binding], initial: targets[track.binding].visible, window: -1,
  }));
  const transforms = sequence.transforms.map(track => {
    const target = targets[track.binding];
    return { track, target, initial: [target.position.clone(), target.quaternion.clone(), target.scale.clone()][track.property] };
  });
  const properties = sequence.properties.map(track => ({
    track, binding: context.rendererProperty(config.bindings[track.binding], track.kind, track.property),
  }));
  const motions = sequence.localMotions.map(track => ({
    track, target: targets[track.binding], initial: targets[track.binding].quaternion.clone(),
  }));
  const particle = index => context.system(config.bindings[index]);
  const particles = sequence.particles.map(track => ({
    track, system: particle(track.binding), clock: null, clip: -1, time: 0,
  }));
  const subEmitters = new Map();
  for (const { track, system } of particles) {
    for (const [index, behavior] of system.behaviors.entries()) {
      const child = behavior.subParticleSystem?.system;
      if (child && !particles.some(row => row.system === child))
        subEmitters.set(child, { clock: null, seed: track.seed + index + 1 });
    }
  }
  const stages = sequence.particleStages.map(track => {
    const system = particle(track.binding);
    const systems = context.systemsUnder(targets[track.binding]);
    return {
      track, system, node: targets[track.binding], rate: system.emissionOverTime,
      stop: track.stopEmissionBindings.map(particle), clear: track.clearBindings.map(particle),
      systems, clocks: [], tick: 0, started: false, ended: false,
    };
  });
  const rotation = new Quaternion();
  let elapsed = 0;
  let sampled = 0;
  let cycle = 0;
  let motionTime = 0;
  let playing = sequence.autoPlay;
  let motionPlaying = playing && motions.length > 0;
  let stopped = true;
  let wasActive = null;
  let holding = false;
  let clocksInitialized = false;
  const captureResumeRotations = () => {
    for (const motion of motions)
      if (motion.track.resumeRotationOnEnable) motion.initial.copy(motion.target.quaternion);
  };

  function initializeParticleClocks() {
    if (clocksInitialized) return;
    for (const row of particles) row.clock = context.clock(row.system);
    for (const [system, row] of subEmitters) row.clock = context.clock(system);
    for (const stage of stages) stage.clocks = stage.systems.map(system => context.clock(system));
    clocksInitialized = true;
  }
  // A manual sequence leaves the emitters on the prefab clock until its first sample.
  if (sequence.autoPlay) initializeParticleClocks();

  function applyTransforms(time) {
    for (const { track, target, initial } of transforms) {
      const clamped = Math.min(track.window.end, Math.max(track.window.start, time));
      const sampled = track.holdOutside || contains(track.window, time) || time === track.window.end
        ? keyAt(track.keys, clamped) : null;
      if (track.property === 1) {
        target.quaternion.copy(sampled ? unityRotation(sampled[0].rotation).slerp(unityRotation(sampled[1].rotation), sampled[2]) : initial);
        continue;
      }
      const position = track.property === 0;
      const value = sampled ? unityVector(sampled[0].value).lerp(unityVector(sampled[1].value), sampled[2]) : initial;
      if (sampled && !position) value.z *= -1;
      const output = position ? target.position : target.scale;
      for (const [index, axis] of axes.entries())
        if ((track.axes ?? 7) & (1 << index)) output[axis] = value[axis];
    }
  }

  function sampleMotion(time) {
    for (const { track, target, initial } of motions) {
      const t = track.stepSeconds > 0 ? Math.floor(time / track.stepSeconds + epsilon) * track.stepSeconds : time;
      const axis = unityVector(track.spinAxis).negate().normalize();
      target.quaternion.copy(initial).multiply(rotation.setFromAxisAngle(axis, t * track.degreesPerSecond * Math.PI / 180));
      const key = keyAt(track.positionKeys, modulo(t, track.positionPeriod));
      if (key) target.position.copy(unityVector(key[0].value).lerp(unityVector(key[1].value), key[2]));
    }
  }

  function clear() {
    for (const activation of activations) activation.window = -1;
    for (const row of particles) {
      row.clip = -1;
      row.clock.reset(row.track.seed);
    }
    for (const { clock, seed } of subEmitters.values()) clock.reset(seed);
    for (const stage of stages) {
      stage.node.visible = false;
      stage.system.emissionOverTime = stage.rate;
      for (const system of stage.stop) context.setEmission(system, true);
      for (const clock of stage.clocks) clock.reset();
      stage.tick = 0;
      stage.started = stage.ended = false;
    }
  }

  function sample(time) {
    for (const row of activations) {
      const window = row.track.windows.findIndex(item => contains(item, time));
      const active = row.track.activeOutside || window >= 0;
      if (active && (!row.target.visible || (row.track.restartOnWindowChange && window >= 0 &&
          row.window >= 0 && window !== row.window))) {
        for (const system of context.systemsUnder(row.target)) system.restart();
        for (const state of particles) if (context.isUnder(state.system.emitter, row.target)) state.clip = -1;
      }
      row.target.visible = active;
      row.window = window;
    }
    applyTransforms(time);
    for (const { track, binding } of properties) {
      if (!binding) continue;
      const key = keyAt(track.keys, time);
      if (!key?.[0].assigned) { binding.restore(); continue; }
      const a = key[0].value;
      const b = key[1].value;
      const value = new Vector4(a.x, a.y, a.z, a.w);
      if (key[1].assigned) value.lerp(new Vector4(b.x, b.y, b.z, b.w), key[2]);
      binding.set(track.kind === 2 ? value : value.x);
    }
    context.updateMatrices();
    const steps = [];
    for (const row of particles) {
      const clip = visible(row.system.emitter) ? row.track.clips.findIndex(item => contains(item.window, time)) : -1;
      if (clip < 0) { row.clip = -1; continue; }
      const item = row.track.clips[clip];
      const local = Math.max(0, item.clipIn + (time - item.window.start) * item.rate);
      if (row.clip !== clip || row.time > local + epsilon) {
        row.clock.reset(row.track.seed);
        row.time = 0;
      }
      steps.push(local - row.time);
      row.clock.advance(local - row.time);
      row.clip = clip;
      row.time = local;
    }
    const delta = Math.max(0, ...steps);
    for (const { clock } of subEmitters.values()) clock.advance(delta);
    for (const stage of stages) {
      const local = time - stage.track.start;
      if (local < -epsilon) continue;
      if (!stage.started) {
        stage.started = true;
        stage.node.visible = true;
        if (stage.track.overrideStartEmissionRate)
          stage.system.emissionOverTime = new ConstantValue(stage.track.startEmissionRate);
      }
      const tick = Math.floor(local / sourceStep + epsilon);
      while (stage.tick < tick) {
        for (const clock of stage.clocks) clock.advance(sourceStep);
        stage.tick++;
      }
      if (!stage.ended && stage.track.stopAfter > 0 && local + epsilon >= stage.track.stopAfter) {
        stage.ended = true;
        stage.system.emissionOverTime = new ConstantValue(0);
        for (const system of stage.stop) context.setEmission(system, false);
        for (const system of stage.clear) system.particleNum = 0;
      }
    }
  }

  function seek(time) {
    initializeParticleClocks();
    elapsed = Math.max(0, time);
    const duration = sequence.duration;
    const nextCycle = sequence.wrap === 2 ? Math.floor(elapsed / duration) : 0;
    const local = sequence.wrap === 2 ? modulo(elapsed, duration) :
      sequence.wrap === 3 ? duration - Math.abs(modulo(elapsed, duration * 2) - duration) : Math.min(elapsed, duration);
    if (stopped || local < sampled - epsilon || nextCycle !== cycle) {
      clear();
      sample(0);
      sampled = 0;
      cycle = nextCycle;
      stopped = false;
    }
    if (particles.length || stages.length) {
      while (local - sampled > sourceStep + epsilon) {
        sampled += sourceStep;
        sample(sampled);
      }
    }
    sample(local);
    sampled = local;
  }

  function finish() {
    if (stopped) return;
    stopped = true;
    elapsed = 0;
    for (const { track, target, initial } of activations)
      if (track.onStop !== 2) target.visible = track.onStop === 3 || (track.onStop === 0 && initial);
    for (const { binding } of properties) binding?.restore();
  }

  return {
    update(time, delta, unscaledDelta = delta) {
      const step = sequence.unscaledTime ? unscaledDelta : delta;
      const active = visible(host) && (!activationSource || visible(activationSource));
      if (active !== wasActive) {
        if (!active) this.stop();
        else {
          captureResumeRotations();
          if (wasActive === false) {
            playing = sequence.autoPlay;
            motionPlaying = playing && motions.length > 0;
          }
        }
        wasActive = active;
      }
      if (!active) return;
      if (playing) {
        seek(elapsed + step);
        if (sequence.wrap < 2 && elapsed >= sequence.duration) {
          holding = sequence.wrap === 1;
          if (!holding) finish();
          playing = false;
        }
      }
      if (motionPlaying) { motionTime += step; sampleMotion(motionTime); }
    },
    play() {
      if (stopped || holding) this.seek(0);
      holding = false;
      playing = true;
      motionPlaying = motions.length > 0;
    },
    pause() { playing = motionPlaying = false; },
    stop() {
      this.pause();
      motionTime = 0;
      finish();
      if (sequence.resetTransformsOnDisable) applyTransforms(0);
    },
    seek(time) { seek(time); motionTime = Math.max(0, time); sampleMotion(motionTime); },
    get time() { return elapsed; },
    get holding() { return holding; },
    get playing() { return playing; },
    dispose() { this.stop(); },
  };
}
