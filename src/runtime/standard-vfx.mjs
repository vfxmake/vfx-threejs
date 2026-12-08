import {
  BufferGeometry, Color, Euler, Float32BufferAttribute, Matrix4, Mesh, Quaternion, Vector3,
} from 'three';
import { ValueGeneratorFromJSON } from 'quarks.core';
import { aimForward, cameraController, postProcessController, unityVector } from './standard-vfx-camera.mjs';
import { sequenceController } from './standard-vfx-sequence.mjs';
import {
  beamController, manualSubEmitterController, particleLaserController, projectileController,
} from './standard-vfx-behaviour.mjs';

const radians = Math.PI / 180;
const forward = new Vector3(0, 0, -1);
const cameraUp = new Vector3(0, 1, 0);

function sampleGradient(keys, time, mode, field) {
  const index = keys.findIndex(key => key.time > time);
  if (index <= 0) return keys[index === 0 ? 0 : keys.length - 1][field];
  const a = keys[index - 1];
  const b = keys[index];
  if (mode === 'Fixed') return b[field];
  const t = (time - a.time) / (b.time - a.time);
  if (field === 'alpha') return a.alpha + (b.alpha - a.alpha) * t;
  return a.color.map((value, channel) => value + (b.color[channel] - value) * t);
}

function beamGeometry(line) {
  const geometry = new BufferGeometry();
  const positions = [];
  const colors = [];
  const uvs = [];
  const indices = [];
  const width = ValueGeneratorFromJSON(line.width);
  const memory = [];
  width.startGen(memory);
  const { colorKeys, alphaKeys, gradientMode } = line.gradient;
  const sections = 16;
  for (let index = 0; index <= sections; index++) {
    const t = index / sections;
    const half = width.genValue(memory, t) * .5;
    const color = sampleGradient(colorKeys, t, gradientMode, 'color');
    const alpha = sampleGradient(alphaKeys, t, gradientMode, 'alpha');
    positions.push(-half, t, 0, half, t, 0);
    for (let side = 0; side < 2; side++) {
      colors.push(color[0], color[1], color[2], alpha);
      uvs.push(t, side * line.textureScale[1]);
    }
    const i = index * 2;
    if (index < sections) indices.push(i, i + 1, i + 2, i + 1, i + 3, i + 2);
  }
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 4));
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function createLaser(runtime, line, settings, host, node, impact, resources, preview = {}) {
  const beam = new Mesh(beamGeometry(line));
  beam.material.visible = false;
  beam.matrixAutoUpdate = false;
  node.add(beam);
  const source = resources.materials[line.material];
  const draw = runtime.attachSurface(beam, source.userData.lgpkgVfx, resources.textures,
    { source, tint: line.tint, order: line.sortOrder });
  const particles = [];
  const impactSystems = [];
  const start = new Vector3();
  const end = new Vector3();
  const local = new Vector3();
  const direction = new Vector3();
  const eye = new Vector3();
  const right = new Vector3();
  const normal = new Vector3();
  const contactNormal = new Vector3();
  const pose = new Matrix4();
  const inverse = new Matrix4();
  const rotation = new Quaternion();
  const hostRotation = new Quaternion();
  const scales = new Vector3();
  let contact = null;
  let startedAt = settings.playOnEnable || preview.contactDistance != null ? 0 : Infinity;
  let stopAt = preview.stopSeconds ?? Infinity;
  let stopping = false;
  let finished = false;
  let hit = false;
  let length = 0;
  let range = settings.maxLength;
  host.traverse(object => { if (object.type === 'ParticleEmitter') particles.push(object.system); });
  const originalEmission = new Map(particles.map(system => [system, system.onlyUsedByOther]));
  impact?.traverse(object => { if (object.type === 'ParticleEmitter') impactSystems.push(object.system); });
  if (startedAt === Infinity) for (const system of particles) system.pause();
  for (const system of impactSystems) system.pause();
  if (impact) impact.visible = false;

  function update(time) {
    host.getWorldPosition(start);
    host.getWorldQuaternion(hostRotation);
    direction.copy(forward).applyQuaternion(hostRotation);
    const age = time - startedAt;
    const stop = settings.continuous ? stopAt : Math.min(stopAt, startedAt + settings.growthSeconds + settings.holdSeconds);
    const active = age >= 0 && time < stop;
    beam.visible = active;
    if (!active) {
      if (age >= 0 && !stopping) {
        for (const system of particles) {
          system.onlyUsedByOther = true;
          system.endEmit();
        }
        stopping = true;
      }
      if (!finished && age >= 0 && time >= stop + settings.releaseSeconds) {
        if (settings.deactivateOnFinish)
          for (const system of particles) if (!impactSystems.includes(system)) system.particleNum = 0;
        finished = true;
      }
      return;
    }
    const progress = settings.growthSeconds > 0 ? Math.min(1, age / settings.growthSeconds) : 1;
    length = range * progress;
    end.copy(start).addScaledVector(direction, length);
    const target = contact?.point ??
      (preview.contactDistance == null ? null : local.copy(start).addScaledVector(direction, preview.contactDistance));
    const touched = target && target.distanceTo(start) <= length + 1e-7;
    if (touched) {
      end.copy(target);
      length = end.distanceTo(start);
      contactNormal.copy(contact?.normal ?? direction).multiplyScalar(contact ? 1 : -1);
    }
    if (impact && touched) {
      impact.position.copy(impact.parent.worldToLocal(local.copy(end).addScaledVector(contactNormal, settings.impactOffset)));
      if (settings.orientImpactAlongBeam) rotation.copy(hostRotation);
      else rotation.setFromUnitVectors(forward, contactNormal);
      impact.quaternion.copy(impact.parent.getWorldQuaternion(hostRotation).invert().multiply(rotation));
      if (!hit) {
        for (const system of impactSystems) system.restart();
        impact.visible = true;
        hit = true;
      }
    }
    beam.visible = length > 1e-6;
  }

  return {
    update,
    prepare(camera) {
      if (!beam.visible) return;
      direction.subVectors(end, start).normalize();
      if (camera.isOrthographic) camera.getWorldDirection(eye).negate();
      else camera.getWorldPosition(eye).sub(start);
      right.crossVectors(direction, eye);
      if (right.lengthSq() < 1e-10) right.crossVectors(direction, cameraUp);
      if (right.lengthSq() < 1e-10) right.set(1, 0, 0);
      right.normalize();
      normal.crossVectors(right, direction);
      rotation.setFromRotationMatrix(pose.makeBasis(right, direction, normal));
      pose.compose(start, rotation, scales.set(settings.size * (line.widthMultiplier ?? 1), length, 1));
      beam.matrix.multiplyMatrices(inverse.copy(node.matrixWorld).invert(), pose);
      beam.updateMatrixWorld(true);
      const uniforms = draw.info.material.uniforms;
      const tile = (name, count) => {
        const transform = uniforms[name]?.value;
        if (transform) { transform.x = count * length / Math.max(settings.size, 1e-5); transform.z = 0; }
      };
      tile('_MainTex_ST', settings.mainTilesPerUnit);
      if (settings.tileNoise) tile(settings.noiseTexture + '_ST', settings.noiseTilesPerUnit);
    },
    setEndpoints(from, to) {
      aimForward(host, to, from);
      range = from.distanceTo(to);
    },
    setContact(point, normal) { contact = point ? { point: point.clone(), normal: normal.clone() } : null; },
    play() {
      startedAt = runtime.time;
      stopAt = Infinity;
      stopping = finished = hit = false;
      for (const system of particles) {
        system.onlyUsedByOther = originalEmission.get(system);
        system.restart();
      }
      for (const system of impactSystems) system.pause();
      if (impact) impact.visible = false;
    },
    stop() { stopAt = runtime.time; },
    dispose() {
      draw.dispose();
      beam.removeFromParent();
      beam.geometry.dispose();
      beam.material.dispose();
    },
  };
}

export function standardAssetKey(reference) {
  return [reference.kind ?? 'effect', reference.guid, reference.localFileID ?? '', reference.sourceVersion ?? ''].join('/');
}

export function standardReferences(data) {
  if (data?.dependencies) return data.dependencies;
  return (data?.components ?? []).flatMap(({ enabled, config }) =>
    enabled && config.mode === 'ParticleEvents'
      ? [config.data.expiry.prefab, config.data.impact.prefab].filter(Boolean)
      : []);
}

function stripController(runtime, line, host, resources, trail = false) {
  const historyLimit = 512;
  const maxPoints = trail ? historyLimit + 1 : Math.max(2, line.points?.length ?? 0);
  const geometry = new BufferGeometry();
  const position = new Float32BufferAttribute(new Float32Array(maxPoints * 6), 3);
  const color = new Float32BufferAttribute(new Float32Array(maxPoints * 8), 4);
  const uv = new Float32BufferAttribute(new Float32Array(maxPoints * 4), 2);
  const indices = [];
  for (let i = 0; i < maxPoints - 1; i++) {
    const a = 2 * i;
    indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  geometry.setAttribute('position', position);
  geometry.setAttribute('color', color);
  geometry.setAttribute('uv', uv);
  geometry.setIndex(indices);
  geometry.setDrawRange(0, 0);
  const mesh = new Mesh(geometry);
  mesh.material.visible = false;
  const source = resources.materials[line.material];
  host.add(mesh);
  const draw = runtime.attachSurface(mesh, source.userData.lgpkgVfx, resources.textures, {
    source, tint: line.tint, order: line.sortOrder,
  });
  const output = draw.mesh.geometry;
  const points = (line.points ?? []).map(point => Array.isArray(point)
    ? new Vector3(point[0], point[1], -point[2]) : unityVector(point));
  const history = [];
  const staticUv = trail && line.source.textureMode === 'Static';
  const tiled = staticUv || line.source.textureMode === 'Tile';
  // Unity TrailRenderer defaults to converting authored gradient RGB in a linear project.
  const linearTrailColor = trail && line.source.applyActiveColorSpace !== false ? new Color() : null;
  const curve = ValueGeneratorFromJSON(line.width);
  const memory = [];
  curve.startGen(memory);
  let width = line.widthMultiplier ?? 1;
  let endpoints;
  let emitting = true;
  let staticPathLength = 0;
  let cutoff = 0;
  const worldPoint = new Vector3();
  const tailPoint = new Vector3();
  const direction = new Vector3();
  const facing = new Vector3();
  const side = new Vector3();
  const corner = new Vector3();
  const inverse = new Matrix4();
  function prepare(camera) {
    const path = trail ? history.map(row => row.point) : endpoints ??
      (line.source.useWorldSpace ? points : points.map(point => host.localToWorld(point.clone())));
    const distances = [];
    let headDistance = 0;
    if (trail && path.length) {
      const [oldest, next] = history;
      if (next && oldest.time < cutoff) {
        // Unity trims the last segment at the lifetime boundary before sampling the curves.
        path[0] = tailPoint.copy(oldest.point).lerp(next.point, (cutoff - oldest.time) / (next.time - oldest.time));
      }
      // The live head follows the emitter between stored samples. Unity samples
      // width, color and U from the head toward the tail, by distance.
      if (emitting && line.source.emitting !== false && !worldPoint.equals(path.at(-1))) {
        headDistance = worldPoint.distanceTo(path.at(-1));
        path.push(worldPoint);
      }
      path.reverse();
      distances.push(0);
      for (let index = 1; index < path.length; index++)
        distances.push(distances[index - 1] + path[index - 1].distanceTo(path[index]));
    }
    mesh.visible = line.enabled !== false && path.length >= 2 && (!trail || distances.at(-1) > 1e-8);
    output.setDrawRange(0, mesh.visible ? (path.length - 1) * 6 : 0);
    if (!mesh.visible) return;
    inverse.copy(host.matrixWorld).invert();
    const positions = output.getAttribute('position');
    const colors = output.getAttribute('vfxParticleColor');
    const uvs = output.getAttribute('vfxMeshUV0');
    const { colorKeys, alphaKeys, gradientMode } = line.gradient;
    let distance = 0;
    for (let index = 0; index < path.length; index++) {
      const point = path[index];
      const previous = path[Math.max(0, index - 1)];
      const next = path[Math.min(path.length - 1, index + 1)];
      const t = trail ? distances[index] / distances.at(-1) : index / (path.length - 1);
      distance += previous.distanceTo(point);
      direction.subVectors(next, previous).normalize();
      if (line.source.alignment === 'TransformZ') {
        facing.set(0, 0, 1).transformDirection(host.matrixWorld);
      } else if (camera.isOrthographic) camera.getWorldDirection(facing).negate();
      else camera.getWorldPosition(facing).sub(point);
      side.crossVectors(direction, facing).normalize();
      const half = curve.genValue(memory, t) * width / 2;
      const rgb = sampleGradient(colorKeys, t, gradientMode, 'color');
      const linear = linearTrailColor?.setRGB(rgb[0], rgb[1], rgb[2]).convertSRGBToLinear();
      const alpha = sampleGradient(alphaKeys, t, gradientMode, 'alpha');
      // Static U is anchored to the first emitted point, even after it expires.
      const u = tiled ? distance - (staticUv ? staticPathLength + headDistance : 0) : t;
      for (let edge = 0; edge < 2; edge++) {
        corner.copy(point).addScaledVector(side, edge === 0 ? -half : half).applyMatrix4(inverse);
        const vertex = index * 2 + edge;
        positions.setXYZ(vertex, corner.x, corner.y, corner.z);
        colors.setXYZW(vertex, linear?.r ?? rgb[0], linear?.g ?? rgb[1], linear?.b ?? rgb[2], alpha);
        uvs.setXYZW(vertex, u * line.textureScale[0], edge * line.textureScale[1], 0, 0);
      }
    }
    positions.needsUpdate = colors.needsUpdate = uvs.needsUpdate = true;
  }
  return {
    prepare,
    update(time) {
      if (!trail) return;
      cutoff = time - line.source.time;
      while (history.length > 1 && history[1].time <= cutoff) history.shift();
      if (history.length === 1 && history[0].time < cutoff) history.length = 0;
      if (!emitting || line.source.emitting === false) return;
      host.getWorldPosition(worldPoint);
      const last = history.at(-1);
      const travelled = last?.point.distanceTo(worldPoint) ?? 0;
      if (last && (travelled === 0 || travelled < line.source.minVertexDistance)) return;
      if (staticUv) staticPathLength = last ? staticPathLength + travelled : 0;
      if (history.length >= historyLimit) history.shift();
      history.push({ time, point: worldPoint.clone() });
    },
    setEndpoints(start, end) { endpoints = [start.clone(), end.clone()]; },
    setWidth(value) { width = value; },
    reset() { history.length = 0; staticPathLength = 0; emitting = true; },
    end() { emitting = false; },
    dispose() {
      draw.dispose();
      mesh.removeFromParent();
      geometry.dispose();
      mesh.material.dispose();
    },
  };
}

function particleEventsController(host, config, context) {
  const { system, runtime } = context;
  const interval = config.interval;
  const target = system(interval.system);
  const manual = target && interval.action === 0
    ? manualSubEmitterController(target, interval.subEmitterSlots ?? [], context) : null;
  let elapsed = interval.initialElapsed;
  const expiry = system(config.expiry.system);
  const impact = system(config.impact.system);
  const audio = config.audio;
  let next = audio.repeat ? audio.startSeconds : Infinity;
  let randomVolume = audio.randomVolume;
  let volume;
  let stopVoice;
  let age = 0;
  const expires = ({ particle }) => {
    const point = new Vector3().copy(particle.position);
    if (!expiry.worldSpace) point.applyMatrix4(particle.parentMatrix ?? expiry.emitter.matrixWorld);
    runtime.spawnStandardEffect(config.expiry.prefab, point, config.expiry.lifetime, undefined, host);
  };
  const hit = ({ emitter, point, normal }) => {
    if (emitter !== impact.emitter) return;
    const position = point.clone().addScaledVector(normal, config.impact.surfaceOffset);
    const { rotationMode, euler } = config.impact;
    const rotation = new Quaternion();
    if (rotationMode === 2) {
      rotation.setFromEuler(new Euler(-euler.x * radians, -euler.y * radians, euler.z * radians, 'YXZ'));
    } else {
      const direction = rotationMode === 1 ? host.getWorldPosition(new Vector3()).sub(position) : normal;
      if (direction.lengthSq() > 0) rotation.setFromUnitVectors(forward, direction.normalize());
    }
    runtime.spawnStandardEffect(config.impact.prefab, position, config.impact.lifetime, rotation,
      config.impact.worldSpace ? undefined : host);
  };
  if (expiry && config.expiry.prefab) expiry.addEventListener('particleDied', expires);
  if (impact && config.impact.prefab) runtime.addEventListener('particlecollision', hit);
  return {
    update(time, delta) {
      age += delta;
      if (target && interval.seconds > 0) {
        elapsed += delta;
        if (elapsed + 1e-8 >= interval.seconds && context.visible(target.emitter) && (interval.action === 1 || !target.paused)) {
          elapsed = 0;
          if (interval.action === 1) context.playParticle(target);
          else manual?.trigger();
        }
      }
      manual?.update(delta);
      if (audio.source && (randomVolume || age >= next)) {
        if (randomVolume) volume = audio.minVolume + Math.random() * (audio.maxVolume - audio.minVolume);
        if (age >= next) next = audio.repeatSeconds > 0 ? age + audio.repeatSeconds : Infinity;
        randomVolume = false;
        stopVoice?.();
        stopVoice = context.playAudio(audio.source, volume);
      }
    },
    triggerManual() { manual?.trigger(); },
    dispose() {
      expiry?.removeEventListener('particleDied', expires);
      runtime.removeEventListener('particlecollision', hit);
      stopVoice?.();
    },
  };
}

export function attachVfxControllers(runtime, data, resources, preview) {
  const lasers = new Map();
  const updates = [];
  const sampleTrails = [];
  const prepare = [];
  const cleanups = [];
  const components = [];
  const disposables = new Map();
  const isUnder = (object, ancestor) => {
    if (!ancestor) return false;
    for (; object; object = object.parent) if (object === ancestor) return true;
    return false;
  };
  const registry = {
    lasers, updates, sampleTrails, prepare, cleanups, components,
    release(host) {
      for (const [dispose, owner] of disposables) if (isUnder(owner, host)) dispose();
    },
  };
  const visible = host => {
    for (; host && host !== runtime; host = host.parent) if (!host.visible) return false;
    return Boolean(host);
  };
  function register(controller, host, requireVisible = true, frameUpdates = updates) {
    let disposed = false;
    const active = () => !disposed && (requireVisible ? visible(host) : isUnder(host, runtime));
    if (controller.update) frameUpdates.push((...args) => { if (active()) controller.update(...args); });
    if (controller.prepare) prepare.push((...args) => { if (active()) controller.prepare(...args); });
    if (controller.dispose) {
      const dispose = () => {
        if (!disposables.delete(dispose)) return;
        disposed = true;
        controller.dispose();
      };
      disposables.set(dispose, host);
      cleanups.push(dispose);
    }
    return controller;
  }
  if (data && data.version !== 1) throw new Error('Unsupported standard VFX binding.');
  const objects = new Map();
  runtime.effect.traverse(host => {
    if (data) objects.set(host.uuid, host);
    const trail = host.userData.lgpkgTrailRenderer;
    if (trail) register(stripController(runtime, trail, host, resources, true), host, true, sampleTrails);
  });
  if (!data) return registry;
  const prefabRoot = runtime.effect.children.length === 1 ? runtime.effect.children[0] : null;
  const node = reference => objects.get(data.nodes[reference?.nodeId]);
  const system = reference => objects.get(data.emitters[reference?.nodeId])?.system;
  const lines = new Map();
  const trails = new Map();
  const laserLines = new Set(data.components.filter(row => row.enabled && row.config.mode === 'Laser' && row.config.data.line?.renderer)
    .map(row => row.config.data.line.renderer.nodeId));
  for (const line of data.lines) {
    if (laserLines.has(line.node)) continue;
    const host = node({ nodeId: line.node });
    lines.set(line.node, register(stripController(runtime, line, host, resources), host));
  }
  for (const line of data.trails ?? []) {
    const host = node({ nodeId: line.node });
    trails.set(line.node, register(stripController(runtime, line, host, resources, true), host));
  }
  const context = {
    runtime, node, system, lines, trails, isUnder, visible,
    emitter: uuid => objects.get(uuid)?.system,
    systemsUnder: host => runtime.systems.filter(system => isUnder(system.emitter, host)),
    setEmission: (system, active) => runtime.setParticleEmission(system, active),
    playParticle(system) {
      if (system.emitEnded || system.time === 0) system.restart();
      else if (system.paused) system.play();
    },
    clock: system => runtime.manageParticle(system),
    updateMatrices: () => runtime.effect.updateWorldMatrix(false, true),
    rendererProperty(reference, kind, property) {
      const host = node(reference);
      const line = lines.get(reference.nodeId);
      if (kind === 0 && line) {
        const initial = data.lines.find(row => row.node === reference.nodeId).widthMultiplier ?? 1;
        return { set: value => line.setWidth(value), restore: () => line.setWidth(initial) };
      }
      const materials = [
        ...runtime.custom.filter(row => row.system.emitter.parent === host).flatMap(row => row.draws.map(draw => draw.info.material)),
        ...[...runtime.staticDraws].filter(draw => isUnder(draw.mesh, host)).map(draw => draw.info.material),
      ];
      const values = materials.map(material => material.uniforms?.[property]).filter(Boolean);
      const initial = values.map(uniform => uniform.value?.clone?.() ?? uniform.value);
      const assign = (uniform, value) => {
        if (uniform.value?.copy && value?.isVector4) uniform.value.copy(value);
        else uniform.value = value;
      };
      return values.length ? {
        set: value => values.forEach(uniform => assign(uniform, value)),
        restore: () => values.forEach((uniform, index) => assign(uniform, initial[index])),
      } : null;
    },
    playAudio(reference, volume, onAwake = false) {
      const clip = data.audioSources[`${reference.nodeId}/${reference.slot}`];
      const host = node(reference);
      if (!clip?.enabled || (onAwake && !clip.playOnAwake)) return;
      const buffer = clip?.clip && resources.audio?.get(standardAssetKey(clip.clip));
      runtime.dispatchEvent({ type: 'vfxaudio', clip, volume: volume ?? clip?.volume, host });
      return buffer && runtime.audio?.play(buffer, { ...clip, volume: volume ?? clip.volume }, host);
    },
  };
  for (const component of data.components) {
    const host = node(component.host);
    const { config, type, enabled } = component;
    const settings = config.data;
    const entry = { type, mode: config.mode, host, config, enabled, controller: null };
    components.push(entry);
    if (!enabled) continue;
    let controller;
    if (type === 'VfxSequencePlayer') {
      controller = sequenceController({
        ...config, data: {
          activation: [], transforms: [], properties: [], particles: [], particleStages: [],
          ...settings, localMotions: (settings.localMotions ?? []).map(motion => ({ positionKeys: [], ...motion })),
        },
      }, context, host);
    } else if (type === 'VfxPostProcessPlayer') {
      controller = postProcessController(host, node(config.viewportPlane), config);
    } else {
      switch (config.mode) {
        case 'Laser':
          if (settings.line?.renderer) {
            const line = data.lines.find(line => line.node === settings.line.renderer.nodeId);
            controller = createLaser(runtime, line, settings.line, host, node(settings.line.renderer),
              node(settings.line.impact), resources, preview?.laser);
          } else {
            controller = particleLaserController(host, settings.particles, context, preview?.laser);
          }
          lasers.set(component.host.nodeId, controller);
          break;
        case 'Camera':
          controller = cameraController(host, settings, node(settings.viewportTarget));
          break;
        case 'Beam':
          controller = beamController(host, settings, context);
          break;
        case 'Projectile': {
          const freeFlight = host === prefabRoot && settings.speed === preview?.projectileFreeFlightSpeed && settings.speed > 0;
          // The recording starts the projectile directly and supplies no external hit target.
          const flight = freeFlight ? { ...settings, autoPlay: true, hostReportsHit: true } : settings;
          controller = projectileController(host, flight, context, data.projectileColliders?.[component.host.nodeId]);
          if (freeFlight) registry.projectileCameraTarget = host;
          break;
        }
        case 'ParticleEvents':
          controller = particleEventsController(host, settings, context);
          break;
        case 'DestroyAfter': {
          let elapsed = 0;
          controller = { update(time, delta) {
            elapsed += delta;
            if (elapsed + 1e-8 >= settings) runtime.releaseHost(host);
          } };
          break;
        }
      }
    }
    if (!controller) throw new Error(`Unsupported VFX controller: ${type} ${config.mode}`);
    entry.controller = register(controller, host, type !== 'VfxSequencePlayer');
  }
  return registry;
}
