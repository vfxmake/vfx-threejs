import { Matrix4, Quaternion, Vector3 } from 'three';
import { ConstantValue, Vector3Function } from 'quarks.core';
import { emissionState } from './collision.mjs';
import { aimForward, unityVector } from './standard-vfx-camera.mjs';

const forward = new Vector3(0, 0, -1);
const point = object => object.getWorldPosition(new Vector3());
const rotation = object => object.getWorldQuaternion(new Quaternion());

function sizeBody(system, length) {
  const source = system.startSize;
  const width = source.x?.value ?? source.value ?? 1;
  system.startSize = new Vector3Function(new ConstantValue(width), new ConstantValue(length), new ConstantValue(1));
  for (let i = 0; i < system.particleNum; i++) {
    const particle = system.particles[i];
    const ratio = particle.startSize.y !== 0 ? particle.size.y / particle.startSize.y : 1;
    particle.startSize.y = length;
    particle.size.y = ratio * length;
  }
}

export function particleLaserController(host, data, context, preview = {}) {
  const head = context.node(data.head);
  const bodies = data.bodies.map(context.system);
  const systems = context.systemsUnder(context.node(data.emitter));
  let length = data.distance;
  let running = true;
  let started = false;
  const place = () => {
    if (head) head.position.set(0, 0, -length);
    for (const body of bodies) sizeBody(body, length);
  };
  place();
  const controller = {
    setEndpoints(start, end) {
      aimForward(host, end, start);
      length = Math.max(0, start.distanceTo(end) - data.endOffset);
      place();
    },
    update(time) {
      if (!running) return;
      if (!started) {
        started = true;
        if (data.startEffect) context.runtime.spawnStandardEffect(data.startEffect, point(host), 0, rotation(host), host);
      }
      if (preview.stopSeconds != null && time >= preview.stopSeconds) this.stop();
    },
    play() {
      running = true;
      started = false;
      for (const system of systems) {
        context.setEmission(system, true);
        system.restart();
      }
    },
    stop() {
      if (!running) return;
      running = false;
      for (const system of systems) context.setEmission(system, false);
      if (!data.stopEffect) return;
      const child = context.runtime.spawnStandardEffect(data.stopEffect, point(host), 0, rotation(host), host);
      if (child?.systems[0]) sizeBody(child.systems[0], length);
    },
    get length() { return length; },
    get running() { return running; },
  };
  return controller;
}

export function beamController(host, data, context) {
  let target = context.node(data.target);
  let age = 0;
  const emitters = data.emitters.map(row => {
    const system = context.system(row.system);
    const node = context.node(row.system);
    const shape = system.emitterShape;
    const initialize = shape.initialize.bind(shape);
    const model = { row, system, node, length: 0 };
    shape.initialize = (particle, state) => {
      initialize(particle, state);
      const progress = Math.random();
      particle.position.set(0, 0, -model.length * progress);
      particle.velocity.set(particle.startSpeed, 0, 0);
    };
    return model;
  });
  return {
    setBeamTarget(node) { target = node; },
    update(time, delta) {
      age += delta;
      if (!target) return;
      const end = point(target);
      let formation = data.advanceFormationPerLine ? age * data.lines.length : age;
      for (const item of data.lines) {
        const geometry = context.lines.get(item.renderer.nodeId);
        const scale = item.fixedWidth || data.formationSeconds <= 0 ? 1 : Math.min(1, formation / data.formationSeconds);
        geometry.setEndpoints(end, point(context.node(item.renderer)));
        geometry.setWidth(item.width * scale);
        if (data.advanceFormationPerLine) formation += delta;
      }
      const length = point(host).distanceTo(end);
      const density = data.densityReferenceLength > 0 ? Math.max(1, length / data.densityReferenceLength) : 1;
      for (const model of emitters) {
        model.length = point(model.node).distanceTo(end);
        aimForward(model.node, end);
        model.system.emissionOverTime = new ConstantValue(model.row.baseRate * density);
      }
      const impact = context.node(data.impactNode);
      if (impact) aimForward(impact, point(host), end);
    },
  };
}

export function projectileController(host, data, context, collision) {
  const bodies = context.systemsUnder(context.node(data.body));
  const trails = context.systemsUnder(context.node(data.trail));
  const trailDraws = (data.flightTrails ?? []).map(row => context.trails.get(row.nodeId));
  const origin = new Vector3();
  const direction = new Vector3();
  const acceleration = unityVector(data.flightAcceleration ?? { x: 0, y: 0, z: 0 });
  const collider = context.node({ nodeId: collision?.node }) ?? host;
  const spheres = (collision?.spheres ?? []).map(({ center: [x, y, z], radius }) => ({
    center: new Vector3(x, y, -z), radius,
  }));
  const defaultLifetime = data.lifetime > 0 ? data.lifetime : Infinity;
  let release = defaultLifetime;
  let enabled = data.autoPlay;
  let started = false;
  let age = 0;
  let hit = false;
  let stopAudio;
  function sweep(start, end) {
    const world = context.runtime.collisionWorld;
    if (!world || data.hostReportsHit) return;
    let fraction = Infinity;
    for (const { center, radius } of spheres) {
      const a = collider.localToWorld(center.clone());
      const b = a.clone().add(end).sub(start);
      const hit = world.sweep(a, b, radius * collider.matrixWorld.getMaxScaleOnAxis(), -1, true);
      if (hit) fraction = Math.min(fraction, hit.fraction);
    }
    if (!spheres.length) fraction = world.sweep(start, end, 0, -1, true)?.fraction ?? Infinity;
    return fraction < Infinity ? start.clone().lerp(end, fraction) : undefined;
  }
  const stop = (system, clear) => {
    context.setEmission(system, false);
    if (clear && system) system.particleNum = 0;
  };
  return {
    setup(heading) {
      origin.copy(point(host));
      direction.copy(heading ?? forward.clone().applyQuaternion(rotation(host))).normalize();
      age = 0;
      release = defaultLifetime;
      hit = started = false;
      enabled = true;
      for (const system of [...bodies, ...trails]) {
        context.setEmission(system, true);
        system.restart();
      }
      for (const trail of trailDraws) trail?.reset();
    },
    reportHit(position) {
      if (hit || !enabled) return;
      hit = true;
      if (data.impactPrefab) context.runtime.spawnStandardEffect(data.impactPrefab, position, data.impactLifetime);
      for (const system of bodies) stop(system, true);
      for (const system of trails) stop(system, false);
      for (const reference of data.clearOnHit ?? []) stop(context.system(reference), true);
      for (const reference of data.drainOnHit ?? []) stop(context.system(reference), false);
      for (const trail of trailDraws) trail?.end();
      if (data.stopAtHit) {
        host.position.copy(host.parent ? host.parent.worldToLocal(position.clone()) : position);
        host.updateWorldMatrix(true, true);
      }
      stopAudio?.();
      release = Math.min(release, age + data.releaseAfterHit);
    },
    update(time, delta) {
      if (!enabled) return;
      if (!started) {
        origin.copy(point(host));
        if (direction.lengthSq() === 0) direction.copy(forward).applyQuaternion(rotation(host));
        if (data.muzzlePrefab)
          context.runtime.spawnStandardEffect(data.muzzlePrefab, origin, data.muzzleLifetime, rotation(host));
        if (data.audioSource && !stopAudio) stopAudio = context.playAudio(data.audioSource, undefined, true);
        started = true;
      }
      age += delta;
      if (age >= release) {
        enabled = false;
        stopAudio?.();
        context.runtime.releaseHost(host);
        return;
      }
      if (!hit || !data.stopAtHit) {
        const start = point(host);
        const end = origin.clone().addScaledVector(direction, data.speed * age).addScaledVector(acceleration, .5 * age * age);
        const impact = !hit && sweep(start, end);
        host.position.copy(host.parent ? host.parent.worldToLocal(end.clone()) : end);
        host.updateWorldMatrix(true, true);
        if (impact) this.reportHit(impact);
      }
    },
    dispose() { stopAudio?.(); },
    get hit() { return hit; },
  };
}

export function manualSubEmitterController(system, slots, context) {
  const links = (system?.emitter.userData.lgpkg.manualSubEmitters ?? [])
    .filter(link => slots.includes(link.index)).map(link => ({ ...link, child: context.emitter(link.subParticleSystem) }));
  const pending = [];
  return {
    trigger() {
      for (const { child, probability, properties } of links) {
        if (!child) continue;
        for (const particle of system.particles.slice(0, system.particleNum)) {
          if (particle.died || probability < 1 && Math.random() >= probability) continue;
          const position = new Vector3().copy(particle.position);
          if (!system.worldSpace) position.applyMatrix4(particle.parentMatrix ?? system.emitter.matrixWorld);
          const matrix = new Matrix4().makeTranslation(position.x, position.y, position.z);
          const remaining = Math.max(0, particle.life - particle.age);
          pending.push({
            child, state: emissionState(matrix), properties,
            color: particle.color.clone(), size: particle.size.clone(), rotation: particle.rotation?.clone?.() ?? particle.rotation,
            duration: properties.includes('InheritDuration') ? remaining : child.duration,
            lifetimeRatio: remaining / Math.max(particle.life, 1e-6),
          });
        }
      }
    },
    update(delta) {
      for (let index = pending.length - 1; index >= 0; index--) {
        const { child, state, color, size, rotation, duration, lifetimeRatio, properties } = pending[index];
        if (state.time >= duration) { pending.splice(index, 1); continue; }
        const count = child.particleNum;
        child.emit(delta, state, state.matrix);
        for (let i = count; i < child.particleNum; i++) {
          const target = child.particles[i];
          if (properties.includes('InheritColor')) {
            target.startColor.multiply(color);
            target.color.copy(target.startColor);
          }
          if (properties.includes('InheritSize')) {
            target.startSize.multiply(size);
            target.size.copy(target.startSize);
          }
          if (properties.includes('InheritRotation')) {
            if (target.rotation?.isQuaternion && rotation?.w !== undefined) target.rotation.multiply(rotation);
            else if (typeof target.rotation === 'number' && typeof rotation === 'number') target.rotation += rotation;
          }
          if (properties.includes('InheritLifetime')) target.life *= lifetimeRatio;
        }
      }
    },
  };
}
