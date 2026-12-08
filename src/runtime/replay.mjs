import { ConstantValue, Noise, PiecewiseBezier } from 'quarks.core';

export function randomState(seed) {
  return {
    run(callback) {
      const original = Math.random;
      Math.random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      try { return callback(); } finally { Math.random = original; }
    },
  };
}

export function createReplayEffect(resources) {
  // Quarks 0.18.0 initializes the shared Noise tables in its first constructor.
  randomState(953).run(() => new Noise(new ConstantValue(1), new ConstantValue(1)));
  const effect = randomState(953).run(() => resources.create());
  for (const root of effect.children)
    if (root.userData.lgpkgInactivePrefabRoot) root.visible = true;
  return effect;
}

// Unity's recording can submit the previous step's custom data. Keep the
// normal generator active while replaying any measured random channel.
export function applyRecordingCustomData(runtime, recording) {
  if (!recording) return;
  const { simulationHz, emitters: streams } = recording;
  const emitters = runtime.effect.userData.lgpkgStandardVfx?.emitters;
  for (const [node, { ageSteps = 0, custom2X }] of Object.entries(streams)) {
    const record = runtime.custom.find(({ system }) => system.emitter.uuid === emitters?.[node]);
    if (!record?.customData || !Number.isInteger(ageSteps) || ageSteps < 0 || simulationHz <= 0 ||
        (custom2X !== undefined && !Number.isFinite(custom2X)))
      throw new Error('Invalid recording custom stream for ' + node);
    const ageOffset = ageSteps / simulationHz;
    const read = record.customData.read;
    record.customData.read = (particle, age) => {
      const recordedAge = particle.life > 0 ? Math.max(0, age - ageOffset / particle.life) : age;
      const values = read(particle, recordedAge);
      if (custom2X !== undefined) values[1].x = custom2X;
      return values;
    };
  }
}

export function createRecordingBillboardReplay(runtime, recording) {
  if (!recording) return (_seconds, render) => render();
  const { start, end, fps, simulationHz, packFrameIndices, emitters } = recording;
  const sources = Object.entries(emitters).map(([uuid, bursts]) => {
    const record = runtime.custom.find(({ system }) => system.emitter.uuid === uuid);
    const frame = record?.system.behaviors.find(behavior => behavior.type === 'FrameOverLife')?.frame;
    if (record?.binding.head?.renderMode !== 0 || record.binding.alignment !== 'View' || !(frame instanceof PiecewiseBezier))
      throw new Error('Invalid recorded view billboard: ' + uuid);
    return { system: record.system, frame, bursts };
  });
  return (seconds, render) => {
    if (seconds < start || seconds >= end) return render();
    // Packed GIFs hold the previous sampled frame across omitted frame indices.
    const gifFrame = Math.floor((seconds - start) * fps + 1e-6);
    const packed = packFrameIndices.findLast(index => index <= gifFrame);
    if (packed === undefined) return render();
    const capturedTime = start + Math.round(packed * simulationHz / fps) / simulationHz;
    const restore = [];
    try {
      for (const { system, frame, bursts } of sources) {
        const burst = bursts.findLast(row => row.time <= capturedTime);
        if (!burst || system.particleNum !== burst.particles.length) continue;
        const age = capturedTime - burst.time;
        for (let i = 0; i < system.particleNum; i++) {
          const particle = system.particles[i];
          if (age >= particle.life) continue;
          const { rotationDegrees, size } = burst.particles[i];
          restore.push({ particle, rotation: particle.rotation, size: particle.size.clone(), tile: particle.uvTile });
          particle.rotation = rotationDegrees * (-Math.PI / 180);
          particle.size.setScalar(size);
          particle.uvTile = frame.genValue(particle.memory, age / particle.life);
        }
      }
      return render();
    } finally {
      // Match the reference draw without feeding recorded values into simulation.
      for (const { particle, rotation, size, tile } of restore) {
        particle.rotation = rotation;
        particle.size.copy(size);
        particle.uvTile = tile;
      }
    }
  };
}
