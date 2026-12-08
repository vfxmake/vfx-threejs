import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import { valueCurve } from './value-curve.mjs';

export function planeCollisionWorld(planes) {
  const shapes = planes.map(({ point, normal, layer = 0 }) => {
    const unit = new Vector3().fromArray(normal).normalize();
    return { normal: unit, offset: unit.dot(new Vector3().fromArray(point)), layer };
  });
  return collisionWorldForShapes(shapes);
}

function collisionWorldForShapes(shapes) {
  const surfacePoint = new Vector3();
  return {
    sweep(start, end, radius, mask) {
      let contact = null;
      for (const shape of shapes) {
        if (shape.enabled === false) continue;
        if (shape.layer !== undefined && (mask & (1 << shape.layer)) === 0) continue;
        const from = start.dot(shape.normal) - shape.offset - radius;
        const to = end.dot(shape.normal) - shape.offset - radius;
        if (to > 0 || from <= to) continue;
        // A MeshCollider's face does not catch a particle already behind the quad.
        if (shape.contains && from < -radius) continue;
        const fraction = Math.max(0, from / (from - to));
        const penetration = Math.max(0, -from);
        if (shape.contains && !shape.contains(surfacePoint.lerpVectors(start, end, fraction)
          .addScaledVector(shape.normal, penetration - radius))) continue;
        if (contact === null || fraction < contact.fraction)
          contact = { fraction, normal: shape.normal, penetration };
      }
      return contact;
    },
  };
}

export function prefabParticleCollisionWorld(nodes, getHostWorld) {
  const shapes = nodes.map(node => {
    const { halfWidth, halfHeight, layer } = node.userData.lgpkgParticleCollisionQuad;
    if (!Number.isFinite(halfWidth) || halfWidth <= 0 || !Number.isFinite(halfHeight) || halfHeight <= 0 ||
        !Number.isInteger(layer) || layer < 0 || layer > 31)
      throw new Error(`Invalid particle collision quad: ${node.name}`);
    const inverse = new Matrix4();
    return {
      node, inverse, layer, normal: new Vector3(), offset: 0, enabled: false,
      contains(point) {
        point.applyMatrix4(inverse);
        return Math.abs(point.x) <= halfWidth && Math.abs(point.y) <= halfHeight;
      },
    };
  });
  const local = collisionWorldForShapes(shapes);
  const normalMatrix = new Matrix3();
  const origin = new Vector3();
  return {
    update() {
      for (const shape of shapes) {
        const matrix = shape.node.matrixWorld;
        shape.enabled = matrix.determinant() !== 0;
        if (!shape.enabled) continue;
        shape.inverse.copy(matrix).invert();
        // The reflected Unity Quad faces local +Z in Three.js.
        shape.normal.set(0, 0, 1).applyNormalMatrix(normalMatrix.getNormalMatrix(matrix));
        shape.offset = shape.normal.dot(origin.setFromMatrixPosition(matrix));
      }
    },
    sweep(start, end, radius, mask, dynamic) {
      const prefab = local.sweep(start, end, radius, mask);
      const host = getHostWorld()?.sweep(start, end, radius, mask, dynamic);
      return prefab && (!host || prefab.fraction <= host.fraction) ? prefab : host;
    },
  };
}

function authoredPlaneWorld(transforms) {
  const shapes = transforms.map(node => ({ node, normal: new Vector3(), offset: 0 }));
  const rotation = new Quaternion();
  const point = new Vector3();
  return {
    ...collisionWorldForShapes(shapes),
    update() {
      for (const shape of shapes) {
        rotation.identity();
        for (let node = shape.node; node; node = node.parent) rotation.premultiply(node.quaternion);
        shape.normal.set(0, 1, 0).applyQuaternion(rotation.normalize());
        shape.offset = shape.normal.dot(point.setFromMatrixPosition(shape.node.matrixWorld));
      }
    },
  };
}

export function emissionState(matrix) {
  return {
    matrix, time: 0, waitEmiting: 0, burstIndex: 0, burstWaveIndex: 0,
    burstParticleIndex: 0, burstParticleCount: 0, isBursting: false, travelDistance: 0,
  };
}

const emittingFromCollision = new WeakSet();

export function isEmittingFromCollision(system) {
  return emittingFromCollision.has(system);
}

export function attachParticleCollision(system, config, links, collisionWorld, onCollision, planeTransforms) {
  const authored = planeTransforms && authoredPlaneWorld(planeTransforms);
  const bounce = valueCurve(config.bounce);
  const dampen = valueCurve(config.dampen);
  const lifetimeLoss = valueCurve(config.lifetimeLoss);
  const curves = [bounce, dampen, lifetimeLoss];
  const memory = new WeakMap();
  const pending = [];
  const start = new Vector3();
  const end = new Vector3();
  const point = new Vector3();
  const velocity = new Vector3();
  const normal = new Vector3();
  const inverse = new Matrix4();
  const basis = new Matrix3();
  const inverseBasis = new Matrix3();
  const rotation = new Quaternion();
  const worldRotation = new Quaternion();
  const rollAxis = new Vector3(0, 0, 1);
  const clamp = value => Math.min(1, Math.max(0, value));
  const restart = system.restart.bind(system);
  system.restart = () => {
    pending.length = 0;
    restart();
  };
  const updateEmission = ({ child, state, color, remainingLife }, delta) => {
    const first = child.particleNum;
    emittingFromCollision.add(child);
    try {
      child.emit(delta, state, state.matrix);
    } finally {
      emittingFromCollision.delete(child);
    }
    for (let i = first; i < child.particleNum; i++) {
      const particle = child.particles[i];
      if (color) {
        particle.startColor.multiply(color);
        particle.color.copy(particle.startColor);
      }
      particle.life *= remainingLife;
    }
  };
  const behavior = {
    type: 'LgpkgWorldCollision',
    initialize(particle) {
      const values = [];
      for (const curve of curves) curve.startGen(values);
      memory.set(particle, values);
    },
    reset() {},
    frameUpdate(delta) {
      authored?.update();
      for (let index = pending.length - 1; index >= 0; index--) {
        const contact = pending[index];
        const { child, state } = contact;
        if (state.time >= child.duration) pending.splice(index, 1);
        else updateEmission(contact, delta);
      }
    },
    update(particle, delta) {
      const world = authored ?? collisionWorld();
      if (!world) return;
      const matrix = system.worldSpace ? null : particle.parentMatrix ?? system.emitter.matrixWorld;
      start.copy(particle.position);
      velocity.copy(particle.velocity);
      let scale = 1;
      if (matrix) {
        start.applyMatrix4(matrix);
        velocity.applyMatrix3(basis.setFromMatrix4(matrix));
        scale = system.emitter.matrixWorld.getMaxScaleOnAxis();
      }
      const step = delta * particle.speedModifier;
      end.copy(start).addScaledVector(velocity, step);
      const radius = Math.max(Math.abs(particle.size.x), Math.abs(particle.size.y), Math.abs(particle.size.z)) *
        scale * config.radiusScale * .5;
      const hit = world.sweep(start, end, radius, config.layerMask, config.dynamicColliders);
      if (!hit) return;
      normal.copy(hit.normal).normalize();
      const approach = velocity.dot(normal);
      if (approach >= 0) return;
      point.lerpVectors(start, end, hit.fraction).addScaledVector(normal, hit.penetration ?? 0);
      const t = particle.life > 0 ? particle.age / particle.life : 0;
      const values = memory.get(particle);
      const damping = 1 - clamp(dampen.genValue(values, t));
      const rebound = clamp(bounce.genValue(values, t));
      velocity.multiplyScalar(damping).addScaledVector(normal, -approach * (damping + rebound));
      // Quarks integrates the outgoing velocity for this entire step. Offset
      // the starting position so only the time after contact uses that velocity.
      end.copy(point).addScaledVector(velocity, -step * hit.fraction);
      const speed = velocity.length();
      if (matrix) {
        end.applyMatrix4(inverse.copy(matrix).invert());
        velocity.applyMatrix3(inverseBasis.setFromMatrix4(inverse));
      }
      particle.position.copy(end);
      particle.velocity.copy(velocity);
      const lost = clamp(lifetimeLoss.genValue(values, t)) * particle.life;
      const nextAge = particle.age + lost;
      if (speed < config.minKillSpeed || speed > config.maxKillSpeed || nextAge + delta >= particle.life) {
        // Leave the particle available to the standard death subemitter for
        // this step, then let Quarks retire it after integration.
        particle.age = Math.max(0, particle.life - delta);
      } else {
        particle.age = nextAge;
      }
      point.addScaledVector(normal, -radius);
      for (const { child, probability, inheritRotation, inheritColor, inheritLifetime } of links) {
        if (probability <= 0 || (probability < 1 && Math.random() >= probability)) continue;
        const spawn = new Matrix4();
        if (inheritRotation) {
          if (typeof particle.rotation === 'number') rotation.setFromAxisAngle(rollAxis, particle.rotation);
          else if (particle.rotation) rotation.copy(particle.rotation);
          else rotation.identity();
          if (matrix) {
            matrix.decompose(start, worldRotation, end);
            rotation.premultiply(worldRotation.normalize());
          }
          spawn.makeRotationFromQuaternion(rotation);
        }
        const contact = {
          child, state: emissionState(spawn.setPosition(point)),
          color: inheritColor ? particle.color.clone() : null,
          remainingLife: inheritLifetime ? clamp(1 - t) : 1,
        };
        updateEmission(contact, delta);
        pending.push(contact);
      }
      if (config.sendMessages) onCollision(point.clone(), normal.clone());
    },
  };
  const next = system.behaviors.findIndex(behavior => behavior.type === 'EmitSubParticleSystem');
  system.behaviors.splice(next < 0 ? system.behaviors.length : next, 0, behavior);
}
