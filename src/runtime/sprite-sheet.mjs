import { DataTexture, FloatType, RGBAFormat } from 'three';
import { valueCurve } from './value-curve.mjs';

const lastPhase = 1 - 1e-7;
const phase = value => Math.min(lastPhase, Math.max(0, value));

export function prepareGridSheet(system, sheet) {
  const start = sheet?.startFrame;
  if (sheet?.mode !== 'grid' || sheet.animation !== 'wholeSheet' || sheet.timeMode !== 'lifetime' ||
      sheet.cycleCount !== 1 || sheet.frameCount < 2 || !start ||
      (start.mode === 'constant' && start.value?.value === 0)) return;
  const behavior = system.behaviors.find(behavior => behavior.type === 'FrameOverLife');
  if (!behavior) return;
  const starts = new WeakMap();
  const initialize = behavior.initialize.bind(behavior);
  const count = sheet.frameCount;
  // Quarks sampled the start tile at birth before calling these behaviors.
  behavior.initialize = particle => {
    starts.set(particle, particle.uvTile);
    initialize(particle);
  };
  behavior.update = particle => {
    const age = particle.life > 0 ? phase(particle.age / particle.life) : lastPhase;
    const offset = phase(behavior.frame.genValue(particle.memory, age) / count) * count;
    particle.uvTile = (starts.get(particle) + offset) % count;
  };
}

export function prepareSpriteSheet(system, sheet) {
  if (!sheet?.texture || !sheet.sprites?.length) return null;
  const count = sheet.sprites.length;
  let frame = () => 0;
  if (count > 1) {
    const progression = valueCurve(sheet.frameOverTime);
    const start = valueCurve(sheet.startFrame);
    const births = new WeakMap();
    system.behaviors.push({
      type: 'LgpkgSpriteSheet',
      initialize(particle) {
        const birth = births.get(particle) ?? { memory: [] };
        birth.memory.length = 0;
        progression.startGen(birth.memory);
        start.startGen(birth.memory);
        birth.start = phase(start.genValue(birth.memory, phase(system.emissionState.time / system.duration)));
        births.set(particle, birth);
      },
      frameUpdate() {},
      update() {},
      reset() {},
    });
    frame = particle => {
      const { memory, start } = births.get(particle);
      const age = particle.life > 0 ? phase(particle.age / particle.life) : lastPhase;
      const cycles = age * sheet.cycleCount;
      const offset = phase(progression.genValue(memory, cycles % 1)) + start;
      return (offset % 1) * count;
    };
  }
  const regions = new DataTexture(Float32Array.from(sheet.sprites.flatMap(sprite => sprite.rect)),
    count, 1, RGBAFormat, FloatType);
  regions.needsUpdate = true;
  return { texture: sheet.texture, regions, count, frame, dispose: () => regions.dispose() };
}
