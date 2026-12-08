import {
  ConstantValue, Euler, EulerGenerator, Quaternion, Rotation3DOverLife, RotationGeneratorFromJSON,
  ValueGeneratorFromJSON, Vector3,
} from 'quarks.core';
import { randomState } from './replay.mjs';

function prepareHiddenSubEmitterRotation(system, source) {
  const { startRotation3D, rotationOverLifetime3D } = source;
  if (!source.rendererHidden || !(startRotation3D || rotationOverLifetime3D) ||
      !source.subEmitterInheritance?.some(link => link.inheritRotation) ||
      ![0, 1, 4, 5].includes(system.renderMode)) return;

  const rollOnly = angleZ => new EulerGenerator(new ConstantValue(0), new ConstantValue(0), angleZ, 'YXZ');
  system.startRotation = startRotation3D
    ? RotationGeneratorFromJSON(startRotation3D) : rollOnly(system.startRotation);
  const shape = system.emitterShape;
  const initialize = shape.initialize.bind(shape);
  shape.initialize = (particle, state) => {
    initialize(particle, state);
    // Hidden sprites still need a quaternion for subemission. Quarks has sampled
    // the generator memory and will apply any world-space transform after Shape.
    particle.rotation = new Quaternion();
    system.startRotation.genValue(particle.memory, particle.rotation, 1, state.time / system.duration);
  };

  const roll = system.behaviors.findIndex(behavior => behavior.type === 'RotationOverLife');
  if (roll !== -1) {
    const angularVelocity = rotationOverLifetime3D ? RotationGeneratorFromJSON(rotationOverLifetime3D)
      : rollOnly(system.behaviors[roll].angularVelocity);
    system.behaviors[roll] = new Rotation3DOverLife(angularVelocity);
  }
  for (const behavior of system.behaviors) {
    if (behavior.type !== 'RotationBySpeed') continue;
    const { angularVelocity, speedRange } = behavior;
    const axis = new Vector3(0, 0, 1);
    const increment = new Quaternion();
    behavior.initialize = particle => angularVelocity.startGen(particle.memory);
    behavior.update = (particle, delta) => {
      const phase = (particle.startSpeed - speedRange.a) / (speedRange.b - speedRange.a);
      particle.rotation.multiply(increment.setFromAxisAngle(axis, delta * angularVelocity.genValue(particle.memory, phase)));
    };
  }
}

function prepareMeshLifetimeRotation(system) {
  const start = system.startRotation;
  if (!(start instanceof EulerGenerator)) return;

  // The converter uses YXZ for Unity's separate axes. Scalar Z rotation
  // and the stock rotation-by-speed fallback use XYZ.
  for (const behavior of system.behaviors) {
    if (behavior.type !== 'Rotation3DOverLife' || behavior.angularVelocity.eular?.order !== 'YXZ') continue;
    const { angleX, angleY, angleZ } = behavior.angularVelocity;
    const initialize = behavior.initialize.bind(behavior);
    const angles = new WeakMap();
    const previous = new Quaternion();
    const next = new Quaternion();
    behavior.initialize = particle => {
      initialize(particle);
      if (!(particle.rotation instanceof Quaternion)) return;
      // Quarks has just sampled the birth angles, before applying the shape
      // and world transforms to the particle's quaternion.
      const { x, y, z } = start.eular;
      angles.set(particle, new Euler(x, y, z, 'YXZ'));
    };
    behavior.update = (particle, delta) => {
      const rotation = angles.get(particle);
      if (!rotation) return;
      const time = particle.age / particle.life;
      previous.setFromEuler(rotation).invert();
      rotation.set(
        rotation.x + delta * angleX.genValue(particle.memory, time),
        rotation.y + delta * angleY.genValue(particle.memory, time),
        rotation.z + delta * angleZ.genValue(particle.memory, time),
      );
      // Replace the authored part while retaining the birth transform.
      particle.rotation.multiply(previous.multiply(next.setFromEuler(rotation))).normalize();
    };
  }
}

function prepareLocalBillboardLifetimeRotation(system, source) {
  const renderer = source.vfxRenderer;
  const lifetime = source.rotationOverLifetime3D;
  if (!lifetime || renderer?.alignment !== 'Local' || renderer.head?.renderMode !== 0 ||
      system.getRendererSettings().renderMode !== 0) return;
  const roll = system.behaviors.find(behavior => behavior.type === 'RotationOverLife');
  if (!roll) return;

  const x = ValueGeneratorFromJSON(lifetime.angleX);
  const y = ValueGeneratorFromJSON(lifetime.angleY);
  const tilts = new WeakMap();
  const samples = new WeakMap();
  const seed = (source.randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x2ca7f06d;
  let random = randomState(seed);
  const initialize = roll.initialize.bind(roll);
  const update = roll.update.bind(roll);
  const reset = roll.reset.bind(roll);
  roll.initialize = particle => {
    initialize(particle);
    const memory = [];
    // Keep these samples independent of the existing particle generators.
    random.run(() => {
      x.startGen(memory);
      y.startGen(memory);
    });
    samples.set(particle, memory);
  };
  roll.update = (particle, delta) => {
    // Local billboard Euler angles are (+X, +Y, -Z) in Unity source signs.
    // The exporter stores lifetime X/Y with mesh signs and the fallback Z with its source sign.
    update(particle, -delta);
    const tilt = tilts.get(particle);
    if (!tilt || delta === 0 || particle.life <= 0) return;
    const memory = samples.get(particle);
    const phase = particle.age / particle.life;
    tilt[0] -= delta * x.genValue(memory, phase);
    tilt[1] -= delta * y.genValue(memory, phase);
  };
  roll.reset = () => {
    reset();
    random = randomState(seed);
  };
  return tilts;
}

export function prepareParticleRotation(system, source, trailMeshHead) {
  prepareHiddenSubEmitterRotation(system, source);
  // Older trail exports stored the mesh head's XYZ in the billboard metadata.
  const start = trailMeshHead && source.startRotation3D
    ? RotationGeneratorFromJSON(source.startRotation3D) : system.startRotation;
  prepareMeshLifetimeRotation(system);
  const billboardTilts = prepareLocalBillboardLifetimeRotation(system, source);

  const probability = source.flipRotation;
  if (!(probability > 0)) return { start, billboardTilts };

  let flipSign = () => -1;
  if (probability < 1) {
    // Keep the birth choice independent of the other particle generators.
    const seed = (source.randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x68bc21eb;
    let random = randomState(seed);
    const signs = new WeakMap();
    const startGen = start.startGen.bind(start);
    const restart = system.restart.bind(system);
    system.restart = () => {
      random = randomState(seed);
      restart();
    };
    start.startGen = memory => {
      startGen(memory);
      signs.set(memory, random.run(() => Math.random() < probability) ? -1 : 1);
    };
    flipSign = memory => signs.get(memory) ?? 1;
  }

  const sample = start.genValue.bind(start);
  start.genValue = start.type === 'rotation'
    ? (memory, rotation, delta, time) => sample(memory, rotation, delta * flipSign(memory), time)
    : (memory, time) => flipSign(memory) * sample(memory, time);

  // The same sign applies to the initial angles and all angular changes for this particle.
  for (const behavior of system.behaviors) {
    if (behavior.type !== 'Rotation3DOverLife' && behavior.type !== 'RotationOverLife' &&
        behavior.type !== 'RotationBySpeed') continue;
    const update = behavior.update.bind(behavior);
    behavior.update = (particle, delta) => update(particle, delta * flipSign(particle.memory));
  }
  return { start, flipSign, billboardTilts };
}
