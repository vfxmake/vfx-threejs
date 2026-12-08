import { Euler, Matrix3, Matrix4, Quaternion, Vector3, Vector4 } from 'three';
import {
  ConstantValue, EmitterMode, EulerGenerator, getValueFromEmitterMode, Quaternion as ParticleQuaternion,
  ValueGeneratorFromJSON, Vector3Function,
} from 'quarks.core';
import { randomState } from './replay.mjs';
import { valueCurve } from './value-curve.mjs';

export function prepareEdgeShape(system, shape) {
  if (shape?.type !== 'singleSidedEdge') return;
  const emitter = system.emitterShape;
  const { mode, spread, speed } = emitter;
  const speedMemory = [];
  const animated = mode === EmitterMode.Loop || mode === EmitterMode.PingPong;
  if (animated) speed.startGen(speedMemory);
  const startRotation = system.startRotation;
  const meshRotation = shape.alignMesh && startRotation instanceof EulerGenerator
    ? new Euler(0, 0, 0, 'YXZ') : null;
  let pitch = 0;
  let yaw = 0;
  if (meshRotation) {
    // Use the shape direction before scaling it by start speed. A collapsed Y
    // axis uses Unity's forward direction, regardless of the shape rotation.
    const direction = shape.directionY === 0 ? new Vector3(0, 0, -1)
      : new Vector3(0, shape.directionY, 0).applyQuaternion(system.emitter.quaternion);
    const horizontal = Math.hypot(direction.x, direction.z);
    pitch = -Math.atan2(direction.y, horizontal);
    yaw = horizontal < 1e-7 ? -Math.sign(direction.y) * Math.PI / 2 : Math.atan2(direction.x, direction.z);
  }
  let cycle = 0;
  emitter.update = (system, delta) => {
    if (!animated) return;
    cycle += speed.genValue(speedMemory, system.emissionState.time / system.duration) * delta;
    cycle = ((cycle % 2) + 2) % 2;
  };
  emitter.initialize = (particle, state) => {
    let fraction;
    if (mode === EmitterMode.Burst && state.isBursting) {
      fraction = state.burstParticleCount > 1 ? state.burstParticleIndex / (state.burstParticleCount - 1) : .5;
      if (spread > 0) fraction = Math.floor(fraction / spread) * spread;
    } else {
      const sampling = mode === EmitterMode.Burst ? EmitterMode.Random : mode;
      fraction = getValueFromEmitterMode(sampling, cycle, spread, state);
    }
    particle.position.set((2 * fraction - 1) * shape.halfWidth, 0, 0);
    particle.velocity.set(0, shape.directionY * particle.startSpeed, shape.directionY === 0 ? -particle.startSpeed : 0);
    if (meshRotation) {
      // Unity adds the edge pitch and yaw to the sampled Euler angles before
      // reversing the aligned mesh rotation. The sampled angles already reflect Z.
      const { x, y, z } = startRotation.eular;
      particle.rotation.setFromEuler(meshRotation.set(pitch - x, yaw - y, -z));
    }
  };
}

function prepareMeshVertexLoop(system, shape, randomSeed) {
  const emitter = system.emitterShape;
  const positions = emitter.geometry?.getAttribute('position');
  if (!positions?.count) return;

  const normals = emitter.geometry.getAttribute('normal');
  const scale = new Vector3().fromArray(shape.scale);
  const normal = new Vector3();
  const offset = new Vector3();
  const jitter = new Vector3();
  const { normalOffset, randomPositionAmount } = shape;
  const seed = (randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x165667b1;
  let random = randomState(seed);
  let vertex = 0;
  const restart = system.restart.bind(system);
  system.restart = () => {
    vertex = 0;
    random = randomState(seed);
    restart();
  };

  emitter.initialize = particle => {
    offset.fromBufferAttribute(positions, vertex);
    if (normals) normal.fromBufferAttribute(normals, vertex);
    else normal.set(0, 0, -1);
    vertex = (vertex + 1) % positions.count;
    offset.addScaledVector(normal, normalOffset);
    if (randomPositionAmount > 0) {
      // Unity adds a fixed-length offset in a random direction before applying shape scale.
      random.run(() => {
        const y = 2 * Math.random() - 1;
        const angle = 2 * Math.PI * Math.random();
        const planar = Math.sqrt(1 - y * y);
        jitter.set(Math.cos(angle) * planar, y, Math.sin(angle) * planar);
      });
      offset.addScaledVector(jitter, randomPositionAmount);
    }
    particle.position.copy(offset.multiply(scale));
    particle.velocity.copy(normal.multiply(scale).normalize()).multiplyScalar(particle.startSpeed);
  };
}

function prepareRendererTriangles(emitter, { scale, normalOffset, materialIndex }) {
  const geometry = emitter.geometry;
  const indices = geometry.getIndex();
  const positions = geometry.getAttribute('position');
  const normals = geometry.getAttribute('normal');
  const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count: indices.count, materialIndex: 0 }];
  const triangles = [];
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const normal = new Vector3();
  const normalB = new Vector3();
  const normalC = new Vector3();
  const point = new Vector3();
  const meshScale = new Vector3().fromArray(scale);
  let totalArea = 0;
  for (const group of groups) {
    if (materialIndex !== null && group.materialIndex !== materialIndex) continue;
    for (let i = group.start; i < group.start + group.count; i += 3) {
      a.fromBufferAttribute(positions, indices.getX(i));
      b.fromBufferAttribute(positions, indices.getX(i + 1)).sub(a);
      c.fromBufferAttribute(positions, indices.getX(i + 2)).sub(a);
      const area = normal.crossVectors(b, c).length() / 2;
      if (area > 0) triangles.push({ index: i, end: totalArea += area });
    }
  }
  emitter.initialize = particle => {
    if (!triangles.length) {
      particle.position.set(0, 0, 0);
      particle.velocity.set(0, 0, -particle.startSpeed);
      return;
    }
    const target = Math.random() * totalArea;
    let lo = 0;
    let hi = triangles.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (target < triangles[mid].end) hi = mid;
      else lo = mid + 1;
    }
    const { index } = triangles[lo];
    const ia = indices.getX(index), ib = indices.getX(index + 1), ic = indices.getX(index + 2);
    const radius = Math.sqrt(Math.random());
    const wc = radius * Math.random(), wb = radius - wc, wa = 1 - radius;
    a.fromBufferAttribute(positions, ia);
    b.fromBufferAttribute(positions, ib);
    c.fromBufferAttribute(positions, ic);
    point.copy(a).multiplyScalar(wa).addScaledVector(b, wb).addScaledVector(c, wc);
    if (normals) {
      normal.fromBufferAttribute(normals, ia).multiplyScalar(wa)
        .addScaledVector(normalB.fromBufferAttribute(normals, ib), wb)
        .addScaledVector(normalC.fromBufferAttribute(normals, ic), wc);
    } else {
      normal.crossVectors(b.sub(a), c.sub(a)).normalize();
    }
    particle.position.copy(point.addScaledVector(normal, normalOffset).multiply(meshScale));
    particle.velocity.copy(normal.multiply(meshScale).normalize()).multiplyScalar(particle.startSpeed);
  };
}

function prepareConeVolume(system, length, randomSeed) {
  const emitter = system.emitterShape;
  const seed = (randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x166fdf53;
  let random = randomState(seed);
  const restart = system.restart.bind(system);
  system.restart = () => {
    random = randomState(seed);
    restart();
  };

  const initialize = emitter.initialize.bind(emitter);
  emitter.initialize = (particle, state) => {
    // The volume distance follows the sampled cone direction even at zero or negative birth speed.
    const speed = particle.startSpeed;
    particle.startSpeed = 1;
    initialize(particle, state);
    particle.startSpeed = speed;
    particle.position.addScaledVector(particle.velocity, random.run(() => Math.random()) * length);
    particle.velocity.multiplyScalar(speed);
  };
}

function prepareSphereVolume(emitter, { radius, thickness, axisScale }) {
  if (!(radius > 0 && thickness > 0 && thickness <= 1)) return;
  const innerRadius = 1 - thickness;
  const innerVolume = innerRadius ** 3;
  const scale = axisScale && new Vector3().fromArray(axisScale);
  const initialize = emitter.initialize.bind(emitter);
  emitter.initialize = (particle, state) => {
    initialize(particle, state);
    const radialFraction = particle.position.length() / radius;
    if (radialFraction === 0) return;
    // Reuse Quarks' radial draw and remap its linear CDF to uniform shell volume.
    const sample = Math.min(1, Math.max(0, (radialFraction - innerRadius) / thickness));
    const volumeFraction = innerVolume + sample * (1 - innerVolume);
    particle.position.multiplyScalar(Math.cbrt(volumeFraction) / radialFraction);
    if (scale) {
      // Unity scales the sampled position before deriving the radial birth direction.
      particle.position.multiply(scale);
      particle.velocity.copy(particle.position).normalize().multiplyScalar(particle.startSpeed);
    }
  };
}

export function prepareShapeTransform(system, source) {
  if (!source) return;
  const distribution = source.shapeSemantics?.distribution;
  if (distribution?.type === 'meshVertexLoop') prepareMeshVertexLoop(system, distribution, source.randomSeed);
  if (distribution?.type === 'rendererTriangles') prepareRendererTriangles(system.emitterShape, distribution);
  if (distribution?.type === 'coneVolume') prepareConeVolume(system, distribution.length, source.randomSeed);
  if (distribution?.type === 'sphereVolume' || distribution?.type === 'hemisphereVolume')
    prepareSphereVolume(system.emitterShape, distribution);
  const meshHead = source.vfxRenderer?.head?.renderMode === 2 || system.getRendererSettings().renderMode === 2;
  const align = meshHead && source.shapeSource?.alignToDirection === true && source.shapeSource.shapeType === 'Circle';
  const startRotation = system.startRotation;
  if (align && startRotation.eular?.order === 'XYZ') {
    // The converter encodes scalar mesh roll as XYZ. Unity applies it clockwise in the shape basis.
    const roll = startRotation.angleZ;
    const genValue = roll.genValue.bind(roll);
    roll.genValue = (...args) => -genValue(...args);
  }
  const cone = source.shapeSemantics?.coneTransform;
  const emitter = system.emitterShape;
  const circlePositionScale = emitter.type === 'circle' && source.shapeSemantics?.circlePositionScale;
  const alignConeMesh = source.shapeSemantics?.coneMeshAlignment === true && startRotation instanceof EulerGenerator;
  if (distribution?.type === 'forwardPoint') {
    emitter.initialize = particle => {
      particle.position.set(0, 0, 0);
      particle.velocity.set(0, 0, -particle.startSpeed);
    };
  }
  if (meshHead && emitter.type === 'sphere' && !source.shapeSource?.alignToDirection) {
    // Quarks faces an identity rotation outward for every sphere birth.
    // Unity keeps the sampled initial rotation when direction alignment is disabled.
    const initialize = emitter.initialize.bind(emitter);
    const authoredRotation = new ParticleQuaternion();
    emitter.initialize = (particle, state) => {
      const rotation = particle.rotation instanceof ParticleQuaternion ? particle.rotation : null;
      if (rotation) authoredRotation.copy(rotation);
      initialize(particle, state);
      rotation?.copy(authoredRotation);
    };
  }
  const hemisphereBurst = emitter.type === 'hemisphere' && emitter.mode === EmitterMode.Burst;
  const { position, quaternion } = system.emitter;
  if (!align && !alignConeMesh && !cone && !circlePositionScale && !hemisphereBurst && position.lengthSq() === 0 &&
      quaternion.x === 0 && quaternion.y === 0 && quaternion.z === 0) return;

  // LGPKG stores the shape pose on the emitter for stock Quarks. The runtime
  // uses the Unity node as simulation space and applies the shape pose at birth.
  const offset = position.clone();
  const orientation = quaternion.clone().normalize();
  position.set(0, 0, 0);
  quaternion.identity();
  const initialize = emitter.initialize.bind(emitter);
  const coneBasis = cone && new Vector3().fromArray(cone.basisScale);
  const direction = new Vector3();
  const up = new Vector3();
  const right = new Vector3();
  const basis = new Matrix4();
  const rotation = new Quaternion();
  const coneRotation = alignConeMesh ? new Euler(0, 0, 0, 'YXZ') : null;
  const coneTaper = alignConeMesh ? Math.tan(emitter.angle) : 0;
  emitter.initialize = (particle, state) => {
    initialize(particle, state);
    if (hemisphereBurst && state.isBursting) {
      // The converter's half-turn maps +Z forward and reverses the authored burst X axis.
      particle.position.x = -particle.position.x;
      particle.velocity.x = -particle.velocity.x;
    }
    if (coneBasis) {
      particle.position.multiply(coneBasis);
      particle.velocity.multiply(coneBasis);
      if (cone.preserveStartSpeed)
        particle.velocity.normalize().multiplyScalar(Math.abs(particle.startSpeed));
    }
    if (coneRotation) {
      // The sampled point on the cone base gives its ray, even at zero or negative start speed.
      direction.set(particle.position.x / emitter.radius * coneTaper,
        particle.position.y / emitter.radius * coneTaper, 1).applyQuaternion(orientation).normalize();
      particle.velocity.copy(direction).multiplyScalar(particle.startSpeed);
      // Unity adds the ray's pitch and yaw to the authored Euler angles, then reverses
      // the aligned mesh rotation. The serialized start angles already reflect Z.
      const { x, y, z } = startRotation.eular;
      const pitch = -Math.atan2(direction.y, Math.hypot(direction.x, direction.z));
      const yaw = Math.atan2(direction.x, direction.z);
      particle.rotation.setFromEuler(coneRotation.set(pitch - x, yaw - y, -z));
    } else {
      particle.velocity.applyQuaternion(orientation);
    }
    if (align) {
      // Circle's radial emission direction survives even with zero start speed.
      direction.copy(particle.position).applyQuaternion(orientation).normalize();
      if (direction.lengthSq()) {
        up.set(Math.abs(direction.y) > .9999 ? 1 : 0, Math.abs(direction.y) > .9999 ? 0 : 1, 0);
        right.crossVectors(up, direction).normalize();
        up.crossVectors(direction, right);
        rotation.setFromRotationMatrix(basis.makeBasis(right, up, direction));
        particle.rotation.premultiply(rotation);
      }
    }
    if (circlePositionScale) {
      particle.position.x *= circlePositionScale[0];
      particle.position.y *= circlePositionScale[1];
    }
    particle.position.applyQuaternion(orientation).add(offset);
  };
  return align;
}

export function prepareBillboardTilt(system, source, flipSign, lifetimeTilts) {
  const rotation = source.startRotation3D;
  if ((!rotation && !lifetimeTilts) || system.getRendererSettings().renderMode !== 0) return;
  const axes = rotation ? [rotation.angleX, rotation.angleY] : [];
  if (!lifetimeTilts && axes.every(axis => axis.type === 'ConstantValue' && axis.value === 0)) return;
  const [x, y] = axes.map(ValueGeneratorFromJSON);
  const alignment = source.vfxRenderer?.alignment;
  // These billboard bases use the authored pitch and yaw. The export stores
  // both with mesh Euler signs, so undo that conversion when sampling them.
  const axisSign = ['Local', 'World', 'Velocity'].includes(alignment) ? -1 : 1;
  const tilts = lifetimeTilts ?? new WeakMap();
  const memory = [];
  const seed = source.randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16);
  // Keep the tilt draws independent of Quarks' birth and lifetime samples.
  const tiltSeed = seed ^ 0x9e3779b9;
  let random = randomState(tiltSeed);
  const restart = system.restart.bind(system);
  system.restart = () => {
    random = randomState(tiltSeed);
    restart();
  };
  const shape = system.emitterShape;
  const initialize = shape.initialize.bind(shape);
  shape.initialize = (particle, state) => {
    initialize(particle, state);
    const t = state.time / system.duration;
    const sign = flipSign?.(particle.memory) ?? 1;
    // Sample at birth using the active emission clock, including subemitters.
    memory.length = 0;
    const tilt = rotation ? random.run(() => {
      x.startGen(memory);
      y.startGen(memory);
      return [sign * axisSign * x.genValue(memory, t), sign * axisSign * y.genValue(memory, t)];
    }) : [0, 0];
    tilts.set(particle, tilt);
  };
  return tilts;
}

export function prepareParticleFlip(system, binding, seed) {
  if (!binding.head?.slots.length || !binding.flip) return;
  const probabilities = binding.flip.slice(0, binding.head.renderMode === 2 ? 3 : 2);
  if (!probabilities.some(value => value > 0)) return;
  if (probabilities.every(value => value <= 0 || value >= 1)) {
    const mask = probabilities.reduce((bits, value, axis) => bits | (Number(value >= 1) << axis), 0);
    return () => mask;
  }

  // Birth flips use a separate stream so they cannot shift Quarks' simulation samples.
  const flipSeed = (seed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x85ebca6b;
  const masks = new WeakMap();
  let random = randomState(flipSeed);
  system.behaviors.push({
    type: 'LgpkgParticleFlip',
    initialize(particle) {
      const mask = random.run(() => probabilities.reduce((bits, value, axis) =>
        bits | (Number(Math.random() < value) << axis), 0));
      masks.set(particle, mask);
    },
    update() {},
    frameUpdate() {},
    reset() { random = randomState(flipSeed); },
  });
  return particle => masks.get(particle);
}

export function prepareTrailMeshRotation(system, generator) {
  const rollAxis = new Vector3(0, 0, 1);
  const shape = system.emitterShape;
  const initialize = shape.initialize.bind(shape);
  shape.initialize = (particle, state) => {
    // Quarks skips startRotation for TrailParticle. Set it before shape and world-space transforms.
    if (!(particle.rotation instanceof ParticleQuaternion)) particle.rotation = new ParticleQuaternion();
    generator.startGen(particle.memory);
    const time = state.time / system.duration;
    if (generator.type === 'rotation') generator.genValue(particle.memory, particle.rotation, 1, time);
    else particle.rotation.setFromAxisAngle(rollAxis, generator.genValue(particle.memory, time));
    initialize(particle, state);
  };
}

export function usesWorldMeshHierarchy(system) {
  const source = system.emitter.userData.lgpkg;
  const renderer = source?.vfxRenderer;
  return system.worldSpace && source?.scalingMode === 'Hierarchy' &&
    renderer?.head?.renderMode === 2 && renderer.alignment === 'Local';
}

export function prepareWorldMeshScale(system) {
  if (!usesWorldMeshHierarchy(system)) return;

  const births = new WeakMap();
  const spawn = system.spawn.bind(system);
  const position = new Vector3();
  const rotation = new Quaternion();
  const scale = new Vector3();
  system.spawn = (count, state, matrix) => {
    const first = system.particleNum;
    spawn(count, state, matrix);
    if (first === system.particleNum) return;

    // Quarks folds these scale magnitudes into particle.size at birth.
    matrix.decompose(position, rotation, scale);
    scale.set(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
    const largest = Math.max(scale.x, scale.y, scale.z);
    const smallest = Math.min(scale.x, scale.y, scale.z);
    const basis = smallest > 1e-7 && largest - smallest > largest * 1e-6
      ? { rotation: rotation.clone(), scale: scale.clone() } : undefined;
    for (let i = first; i < system.particleNum; i++) births.set(system.particles[i], basis);
  };
  return births;
}

function evaluate(metadata, seed) {
  const t = 0;
  const random = ((Math.imul(seed >>> 0, 1664525) + 1013904223) >>> 0) / 4294967296;
  if (metadata.mode === 'twoConstants') {
    const { a, b } = metadata.value;
    return a + (b - a) * random;
  }
  if (metadata.mode === 'twoCurves') {
    const min = ValueGeneratorFromJSON(metadata.minimum).genValue([], t);
    const max = ValueGeneratorFromJSON(metadata.maximum).genValue([], t);
    return min + (max - min) * random;
  }
  return ValueGeneratorFromJSON(metadata.value).genValue([], t);
}

function prepareSpeedLimit(system) {
  for (const behavior of system.behaviors) {
    if (behavior.type !== 'LimitSpeedOverLife') continue;
    behavior.update = (particle, delta) => {
      const magnitude = particle.velocity.length();
      const limit = Math.max(0, behavior.speed.genValue(particle.memory, particle.age / particle.life));
      if (magnitude <= limit) return;
      // Unity's tested retention uses a 30 Hz reference step.
      const retention = Math.pow(1 - Math.max(0, Math.min(1, behavior.dampen)), 30 * delta);
      particle.velocity.multiplyScalar((limit + (magnitude - limit) * retention) / magnitude);
    };
  }
}

function attachLifetimeVelocity(system, data) {
  if (data?.schemaVersion !== 'unity_particle_quarks_exporter.velocity_over_lifetime.v2') return false;
  const linear = [data.x, data.y, data.z];
  const angular = [data.orbitalX, data.orbitalY, data.orbitalZ];
  const active = curve => curve && (curve.mode !== 'constant' || curve.value.value !== 0);
  const orbits = angular.some(active);
  const radial = active(data.radial) ? valueCurve(data.radial) : null;
  if (!orbits && !radial && !linear.some(active)) return false;
  const [x, y, z] = linear.map(valueCurve);
  const zero = { mode: 'constant', value: { type: 'ConstantValue', value: 0 } };
  const rates = orbits ? angular.map(curve => valueCurve(curve ?? zero)) : [];
  const pivot = orbits || radial ? [data.orbitalOffsetX, data.orbitalOffsetY, data.orbitalOffsetZ]
    .map(curve => valueCurve(curve ?? zero)) : [];
  const curves = [x, y, z, ...rates, ...pivot];
  if (radial) curves.push(radial);
  const states = new WeakMap();
  const toSimulation = new Matrix3();
  const toModule = new Matrix3();
  const fromWorld = data.space === 'world';
  const changeSpace = fromWorld !== system.worldSpace;
  const origin = new Vector3();
  const relative = new Vector3();
  const displacement = new Vector3();
  const angles = new Euler(0, 0, 0, 'YXZ');
  const rotation = new Quaternion();
  const behaviors = system.behaviors;
  const motionEnd = behaviors.findIndex(behavior =>
    behavior.type === 'LimitSpeedOverLife' || behavior.type === 'EmitSubParticleSystem');
  behaviors.splice(motionEnd < 0 ? behaviors.length : motionEnd, 0, {
    type: 'LgpkgLifetimeVelocity',
    initialize() {},
    frameUpdate() {},
    reset() {},
    update(particle, delta) {
      const { memory, offset } = states.get(particle);
      const t = particle.age / particle.life;
      offset.set(x.genValue(memory, t), y.genValue(memory, t), -z.genValue(memory, t));
      const transform = particle.parentMatrix ?? system.emitter.matrixWorld;
      if (changeSpace) {
        toSimulation.setFromMatrix4(transform);
        if (fromWorld) toSimulation.invert();
      }
      const motionStep = delta * particle.speedModifier;
      if (orbits || radial) {
        relative.copy(particle.position);
        if (system.worldSpace) relative.sub(origin.setFromMatrixPosition(transform));
        if (changeSpace) relative.applyMatrix3(toModule.copy(toSimulation).invert());
        relative.sub(origin.set(pivot[0].genValue(memory, t), pivot[1].genValue(memory, t),
          -pivot[2].genValue(memory, t)));
        if (orbits && motionStep !== 0) {
          // Reflect the angular axes across Z and use the chord velocity so a pure orbit keeps its radius.
          angles.set(-rates[0].genValue(memory, t) * motionStep, -rates[1].genValue(memory, t) * motionStep,
            rates[2].genValue(memory, t) * motionStep);
          rotation.setFromEuler(angles);
          displacement.copy(relative).applyQuaternion(rotation).sub(relative);
          offset.addScaledVector(displacement, 1 / motionStep);
          relative.add(displacement);
        }
        if (radial) offset.addScaledVector(relative.normalize(), radial.genValue(memory, t));
      }
      if (changeSpace) offset.applyMatrix3(toSimulation);
      particle.velocity.add(offset);
    },
  });
  // Remove the previous authored velocity so forces and limit corrections stay in the base velocity.
  behaviors.unshift({
    type: 'LgpkgRestoreBaseVelocity',
    initialize(particle) {
      const memory = [];
      for (const curve of curves) curve.startGen(memory);
      states.set(particle, { memory, offset: new Vector3() });
    },
    frameUpdate() {},
    reset() {},
    update(particle) {
      particle.velocity.sub(states.get(particle).offset);
    },
  });
  return true;
}

function attachLocalForce(system, data, scalingMode) {
  if (data?.schemaVersion !== 'unity_particle_quarks_exporter.force_over_lifetime.v1' || data.space !== 'local') return;
  const curves = [data.x, data.y, data.z].map(valueCurve);
  const [x, y, z] = curves;
  const states = new WeakMap();
  const force = new Vector3();
  const basis = new Matrix3();
  const rotation = new Quaternion();
  const matrix = new Matrix4();
  const behaviors = system.behaviors;
  const index = behaviors.findIndex(({ type }) =>
    type === 'LgpkgLifetimeVelocity' || type === 'LimitSpeedOverLife' || type === 'EmitSubParticleSystem');
  behaviors.splice(index < 0 ? behaviors.length : index, 0, {
    type: 'LgpkgLocalForce',
    initialize(particle) {
      const memory = [];
      for (const curve of curves) curve.startGen(memory);
      states.set(particle, memory);
    },
    update(particle, delta) {
      const memory = states.get(particle);
      const t = particle.age / particle.life;
      force.set(x.genValue(memory, t), y.genValue(memory, t), -z.genValue(memory, t));
      if (system.worldSpace) force.applyMatrix3(basis);
      particle.velocity.addScaledVector(force, delta);
    },
    frameUpdate() {
      if (!system.worldSpace) return;
      // The emitter is a child of the converted Unity transform, with its own shape pose.
      const transform = system.emitter.parent ?? system.emitter;
      if (scalingMode === 'Hierarchy') {
        basis.setFromMatrix4(transform.matrixWorld);
        return;
      }
      // Compose authored rotations without the shear from inherited nonuniform scale.
      rotation.identity();
      for (let node = transform; node; node = node.parent) rotation.premultiply(node.quaternion);
      matrix.makeRotationFromQuaternion(rotation);
      if (scalingMode !== 'Shape') matrix.scale(transform.scale);
      basis.setFromMatrix4(matrix);
    },
    reset() {},
  });
}

export function prepareParticleVelocity(system, source, customDraw) {
  const lifetimeVelocity = attachLifetimeVelocity(system, source?.velocityOverLifetime);
  attachLocalForce(system, source?.forceOverLifetime, source?.scalingMode);
  if (customDraw || lifetimeVelocity) prepareSpeedLimit(system);
}

export function prepareColorBySpeed(system) {
  const behaviors = system.behaviors;
  const index = behaviors.findIndex(behavior => behavior.type === 'ColorBySpeed');
  if (index < 0) return;
  const behavior = behaviors[index];
  const { color, speedRange: { a: min, b: max } } = behavior;
  const hasLifetimeColor = behaviors.some(behavior => behavior.type === 'ColorOverLife');
  const multiplier = new Vector4();

  // Unity samples the combined particle velocity after forces and limits, before applying Speed Modifier.
  // The color multiplies the lifetime tint and is available to linked emitters.
  behaviors.splice(index, 1);
  const next = behaviors.findIndex(behavior => behavior.type === 'EmitSubParticleSystem');
  behaviors.splice(next < 0 ? behaviors.length : next, 0, behavior);
  behavior.update = particle => {
    const speed = particle.velocity.length();
    const phase = min === max ? Number(speed > min) : Math.max(0, Math.min(1, (speed - min) / (max - min)));
    color.genColor(particle.memory, multiplier, phase);
    if (!hasLifetimeColor) particle.color.copy(particle.startColor);
    particle.color.multiply(multiplier);
  };
}

export function prepareSizeBySpeed(system) {
  const behaviors = system.behaviors;
  const index = behaviors.findIndex(behavior => behavior.type === 'SizeBySpeed');
  if (index < 0) return;
  const behavior = behaviors[index];
  const { size, speedRange: { a: min, b: max } } = behavior;
  const hasLifetimeSize = behaviors.some(behavior => behavior.type === 'SizeOverLife');
  const axisScale = size instanceof Vector3Function ? new Vector3() : null;

  // Quarks normally replaces the lifetime size using the particle's launch speed.
  // Evaluate after forces and limits, before collision and linked emitters consume the size.
  behaviors.splice(index, 1);
  const next = behaviors.findIndex(behavior => behavior.type === 'EmitSubParticleSystem');
  behaviors.splice(next < 0 ? behaviors.length : next, 0, behavior);
  behavior.update = particle => {
    const speed = particle.velocity.length() * Math.abs(particle.speedModifier);
    const phase = min === max ? Number(speed >= min) : Math.max(0, Math.min(1, (speed - min) / (max - min)));
    if (!hasLifetimeSize) particle.size.copy(particle.startSize);
    if (axisScale) {
      size.genValue(particle.memory, axisScale, phase);
      particle.size.multiply(axisScale);
    } else {
      particle.size.multiplyScalar(size.genValue(particle.memory, phase));
    }
  };
}

const retainedMotionBehaviors = new Set([
  'ForceOverLife', 'LgpkgLocalForce', 'LgpkgLifetimeVelocity', 'LgpkgRestoreBaseVelocity',
  'LimitSpeedOverLife', 'SpeedOverLife',
]);

function retainParticlesAtLifetimeEnd(system, trailMeshHead, phase, continueMotion = false) {
  const retained = new WeakSet();
  const speedModifiers = new Map();
  for (const behavior of system.behaviors) {
    // Unity keeps integrating mesh spin at the held lifetime phase.
    if (trailMeshHead && behavior.type === 'Rotation3DOverLife') continue;
    if (continueMotion && retainedMotionBehaviors.has(behavior.type)) continue;
    const update = behavior.update.bind(behavior);
    behavior.update = (particle, delta) => {
      if (!retained.has(particle)) update(particle, Math.max(0, Math.min(delta, particle.life * phase - particle.age)));
    };
  }
  system.behaviors.push({
    type: 'LgpkgPauseUntilReplaced',
    initialize(particle) {
      retained.delete(particle);
      if (!Object.hasOwn(particle, 'died')) {
        Object.defineProperty(particle, 'died', {
          get: () => !retained.has(particle) && particle.age >= particle.life,
        });
      }
    },
    frameUpdate() {},
    reset() {},
    update(particle, delta) {
      const end = particle.life * phase;
      const remaining = end - particle.age;
      if (remaining > delta) return;
      retained.add(particle);
      speedModifiers.set(particle, particle.speedModifier);
      if (!continueMotion) particle.speedModifier *= remaining > 0 ? remaining / delta : 0;
      // Quarks integrates motion, advances age, then removes expired particles.
      particle.age = end - delta;
    },
  });
  const update = system.update.bind(system);
  system.update = delta => {
    try {
      update(delta);
    } finally {
      for (const [particle, speed] of speedModifiers) {
        particle.age = particle.life * phase;
        particle.speedModifier = speed;
      }
      speedModifiers.clear();
    }
  };
}

function repeatParticleLifetime(system, startPhase, endPhase) {
  system.behaviors.push({
    type: 'LgpkgLoopUntilReplaced',
    initialize(particle) {
      if (!Object.hasOwn(particle, 'died')) {
        Object.defineProperty(particle, 'died', {
          get: () => !(particle.life > 0) && particle.age >= particle.life,
        });
      }
    },
    frameUpdate() {},
    reset() {},
    update() {},
  });
  const update = system.update.bind(system);
  system.update = delta => {
    update(delta);
    // Quarks advances age after updating lifetime curves. Keep the phase in range
    // for the next update without restarting any of the sampled birth properties.
    for (let i = 0; i < system.particleNum; i++) {
      const particle = system.particles[i];
      const start = particle.life * startPhase;
      const end = particle.life * endPhase;
      if (particle.life > 0 && particle.age >= end) particle.age = start + (particle.age - end) % (end - start);
    }
  };
}

export function prepareRingBuffer(system, { mode, loopRange = [0, 1] }, capacity, trailMeshHead) {
  const [start, end] = loopRange;
  // PauseUntilReplaced holds lifetime-driven visuals and keeps integrating motion.
  if (mode === 'PauseUntilReplaced') retainParticlesAtLifetimeEnd(system, trailMeshHead, 1, true);
  else if (start === end) retainParticlesAtLifetimeEnd(system, trailMeshHead, end);
  else repeatParticleLifetime(system, start, end);

  if (!Number.isInteger(capacity) || capacity < 0) return;
  const birthOrder = new WeakMap();
  let sequence = 0;
  const spawn = system.spawn.bind(system);
  system.spawn = (requested, ...args) => {
    const count = Math.min(capacity, Math.ceil(requested));
    if (count <= 0) return;
    const replace = system.particleNum + count - capacity;
    if (replace > 0) {
      const active = system.particles.slice(0, system.particleNum);
      // Quarks removes dead particles by swapping slots. Track birth order independently.
      const oldest = new Set(active.slice().sort((a, b) => birthOrder.get(a) - birthOrder.get(b)).slice(0, replace));
      let live = 0;
      let reusable = system.particleNum - replace;
      for (const particle of active) system.particles[oldest.has(particle) ? reusable++ : live++] = particle;
      system.particleNum = live;
    }
    const first = system.particleNum;
    spawn(count, ...args);
    for (let i = first; i < system.particleNum; i++) birthOrder.set(system.particles[i], sequence++);
  };
}

const skipScheduledTimeZeroBursts = new WeakSet();

export function skipTimeZeroBursts(system, state) {
  while (system.emissionBursts[state.burstIndex]?.time === 0) state.burstIndex++;
  skipScheduledTimeZeroBursts.add(state);
}

export function prepareScheduledBursts(system, source) {
  if (!source?.length) return;
  const rows = source.map(row => ({ ...row, count: ValueGeneratorFromJSON(row.count) }));
  let clocks = new WeakMap();
  const restart = system.restart.bind(system);
  system.restart = () => {
    clocks = new WeakMap();
    restart();
  };
  function dispatch(clock, state, matrix, through) {
    for (;;) {
      let next = -1;
      let time = Infinity;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const occurrence = row.time + clock.indices[i] * row.interval;
        if (clock.indices[i] < row.cycles && occurrence < time) {
          next = i;
          time = occurrence;
        }
      }
      if (time > through) return;
      clock.indices[next]++;
      const row = rows[next];
      if (Math.random() >= row.probability) continue;
      const previousTime = state.time;
      state.time = time;
      state.isBursting = true;
      try {
        state.burstParticleCount = row.count.genValue(clock.memory, time / system.duration);
        system.spawn(state.burstParticleCount, state, matrix);
      } finally {
        state.isBursting = false;
        state.time = previousTime;
      }
    }
  }
  const emit = system.emit.bind(system);
  system.emit = (delta, state, matrix) => {
    let clock = clocks.get(state);
    if (!clock) {
      const skipTimeZero = skipScheduledTimeZeroBursts.delete(state);
      clock = { indices: rows.map(row => skipTimeZero && row.time === 0 ? 1 : 0), memory: [] };
      for (const row of rows) row.count.startGen(clock.memory);
      clocks.set(state, clock);
    }
    const time = state.time;
    const wrapped = system.looping && time > system.duration;
    if (wrapped) {
      // The end-of-loop Burst belongs to the old cycle, even if a step crosses the boundary.
      system.normalMatrix.getNormalMatrix(matrix);
      dispatch(clock, state, matrix, system.duration);
      clock.indices.fill(0);
    }
    const stopped = system.emitEnded;
    emit(delta, state, matrix);
    if (!stopped) dispatch(clock, state, matrix, Math.min(system.duration, wrapped ? time - system.duration : time));
  };
}

const completeIntervalStates = new WeakSet();

export function emitCompletedIntervals(emit, delta, state, matrix, trigger) {
  if (completeIntervalStates.has(state)) return emit(delta, state, matrix, trigger);
  // Convert the native ceiling to a floor without shifting Burst times.
  const offset = 1 - 1e-8;
  completeIntervalStates.add(state);
  state.waitEmiting -= offset;
  try {
    return emit(delta, state, matrix, trigger);
  } finally {
    state.waitEmiting += offset;
    completeIntervalStates.delete(state);
  }
}

function prepareDelayedEmission(system, delay) {
  const triggerDelays = new WeakMap();
  const emit = system.emit.bind(system);
  const timeRate = system.emissionOverTime;
  const distanceRate = system.emissionOverDistance;
  const useCompletedIntervals = timeRate instanceof ConstantValue && timeRate.value > 0 &&
    distanceRate instanceof ConstantValue && distanceRate.value === 0;
  system.emit = (delta, state, matrix) => {
    if (delta <= 0) return emit(delta, state, matrix);
    if (state !== system.emissionState) {
      // Linked emissions have their own clocks and bypass the standalone delay.
      const active = delta - (triggerDelays.get(state) ?? delay);
      triggerDelays.set(state, Math.max(0, -active));
      if (active <= 1e-8) return;
      delta = active;
    }
    return useCompletedIntervals
      ? emitCompletedIntervals(emit, delta, state, matrix) : emit(delta, state, matrix);
  };
}

export function particleStartDelay(system, delay) {
  if (!delay) return 0;
  const seed = delay.randomSeed || Number.parseInt(system.emitter.uuid.slice(0, 8), 16);
  return Math.max(0, evaluate(delay.delay, seed));
}

export function prepareParticlePrewarm(system, seconds) {
  const steps = Math.round(seconds * 60);
  const update = system.update.bind(system);
  const restart = system.restart.bind(system);
  let pending = true;
  system.prewarm = false;
  system.restart = () => {
    restart();
    pending = true;
  };
  function prewarm() {
    if (!pending || system.paused || system.onlyUsedByOther) return false;
    pending = false;
    for (let i = 0; i < steps; i++) update(1 / 60);
    return true;
  }
  system.update = delta => {
    if (delta > 0) prewarm();
    update(delta);
  };
  return prewarm;
}

export function prepareParticleSemantics(system, source) {
  const emitterSeed = Number.parseInt(system.emitter.uuid.slice(0, 8), 16);
  const colorSeed = source.randomSeed ?? emitterSeed;
  let colorRandom;
  if (source.startColorSemantics?.mode === 'randomColor') {
    colorRandom = randomState(colorSeed);
    const restart = system.restart.bind(system);
    system.restart = () => {
      colorRandom = randomState(colorSeed);
      restart();
    };
    const genColor = system.startColor.genColor.bind(system.startColor);
    system.startColor.genColor = (memory, color) => {
      // Reserve the previous shared RNG draw so that sizes, shapes and lifetimes keep their samples.
      Math.random();
      const phase = colorRandom.run(() => Math.random());
      return genColor(memory, color, phase);
    };
  }
  const initialDelay = particleStartDelay(system, source.startDelay);
  if (initialDelay > 0) prepareDelayedEmission(system, initialDelay);
  const standaloneDelay = system.onlyUsedByOther ? 0 : initialDelay;
  const speed = source.simulationSpeed?.value ?? 1;
  const maxParticles = source.particleCapacity?.maxParticles;
  if (!source.ringBuffer && Number.isInteger(maxParticles) && maxParticles >= 0) {
    const spawn = system.spawn.bind(system);
    system.spawn = (requested, ...args) => {
      const available = maxParticles - system.particleNum;
      if (available > 0 && requested > 0) spawn(Math.min(requested, available), ...args);
    };
  }
  const shape = source.shapeSemantics?.distribution;
  if (shape?.type === 'boxVolume') {
    system.emitterShape = {
      type: 'lgpkgBox',
      initialize(particle) {
        const [x, y, z] = shape.size;
        particle.position.set((Math.random() - .5) * x, (Math.random() - .5) * y, (Math.random() - .5) * z);
        particle.velocity.set(0, 0, -particle.startSpeed);
      },
      update() {},
    };
  }
  let remaining = standaloneDelay;
  let prewarmSeconds = source.prewarmWindow?.seconds ?? 0;
  return {
    reset(nextSeed) {
      if (colorRandom && nextSeed !== undefined && nextSeed !== colorSeed) colorRandom = randomState(nextSeed);
      remaining = standaloneDelay;
      prewarmSeconds = source.prewarmWindow?.seconds ?? 0;
    },
    advance(delta) {
      const scaled = delta * speed;
      const active = scaled - remaining;
      remaining = Math.max(0, remaining - scaled);
      if (active <= 0) return;
      if (prewarmSeconds > 0) {
        // Advance the authored emission clock without running millions of native prewarm ticks.
        const updates = Math.round(prewarmSeconds * 60);
        prewarmSeconds = 0;
        for (let i = 0; i < updates; i++) system.update(1 / 60);
      }
      system.update(active);
    },
  };
}
