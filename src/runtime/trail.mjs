import { BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Mesh, Vector3, Vector4 } from 'three';
import { ColorGeneratorFromJSON, ColorOverLife, ConstantValue, ValueGeneratorFromJSON } from 'quarks.core';
import { emitCompletedIntervals } from './particle-semantics.mjs';
import { ribbonParentForEmission } from './sub-emitters.mjs';

const fields = {
  position: 3, normal: 3, vfxMeshTangent: 4, vfxMeshUV0: 4,
  vfxParticleColor: 4, vfxCustom1: 4, vfxCustom2: 4, vfxParticle: 4,
};
const zero = new Vector4();
const coincidentPoints = 1e-12;

export function prepareTrailHeadColor(system, source) {
  if (!source) return;
  const trailColor = system.behaviors.find(behavior => behavior.type === 'ColorOverLife');
  const headColor = ColorOverLife.fromJSON({ color: source });
  const initializeTrailColor = trailColor.initialize.bind(trailColor);
  // Keep the native trail generator and its birth sample for TrailDraw.
  trailColor.initialize = (particle, owner) => {
    initializeTrailColor(particle, owner);
    headColor.initialize(particle);
  };
  trailColor.update = headColor.update.bind(headColor);
  return headColor.color;
}

function attachHistory(system, semantics, settings, colorGenerators, holdsLifetime) {
  const states = new WeakMap();
  const startLength = system.rendererEmitterSettings.startLength;
  const worldSpace = semantics.worldSpace && !system.worldSpace;
  const minDistanceSq = (semantics.minVertexDistance ?? 0) ** 2;
  const varyingLifetime = startLength.type === 'function' || settings.sizeAffectsLifetime;

  function sample(particle) {
    const position = new Vector3().copy(particle.position);
    if (worldSpace) position.applyMatrix4(particle.parentMatrix ?? system.emitter.matrixWorld);
    const { x, y, z } = particle.size;
    const width = semantics.sizeAffectsWidth === false ? 1 : Math.cbrt(Math.abs(x * y * z));
    return { position, width };
  }

  function updateHistory() {
    const { previous, age, life } = this;
    const state = states.get(this);
    const time = holdsLifetime ? state.time : age;
    while (previous.length && previous.front().expires <= time) previous.dequeue();
    if (varyingLifetime) {
      for (const point of previous.values()) {
        if (point.expires <= time) previous.remove(point);
      }
    }
    if (holdsLifetime ? this.died : age >= life) {
      if (semantics.dieWithParticles) previous.clear();
      return;
    }
    const point = sample(this);
    const distanceSq = state.last ? point.position.distanceToSquared(state.last.position) : Infinity;
    if (distanceSq <= coincidentPoints || distanceSq < minDistanceSq) return;

    // The converter maps Unity's multiplier to stock Quarks' 60 Hz history length.
    const duration = startLength.genValue(this.memory, age / life) * life / 60;
    point.expires = time + duration * (settings.sizeAffectsLifetime ? this.size.x : 1);
    if (point.expires > time) {
      previous.push(point);
      state.last = point;
    }
  }

  system.behaviors.push({
    type: 'LgpkgTrailHistory',
    initialize(particle) {
      const memory = [];
      for (const generator of colorGenerators) generator?.startGen(memory);
      states.set(particle, { memory, last: null, time: 0 });
      particle.update = updateHistory;
    },
    update(particle, delta) {
      // A retained particle's lifetime phase stops advancing while its trail vertices still expire.
      if (holdsLifetime) states.get(particle).time += delta;
    },
    frameUpdate() {}, reset() {},
  });
  return { states, sample, worldSpace };
}

export class TrailDraw {
  constructor(runtime, info, system, source, headColor) {
    this.info = info;
    this.system = system;
    const semantics = source.trailSemantics ?? {};
    const settings = source.trailModuleSource ?? {};
    this.inheritColor = settings.inheritParticleColor !== false;
    this.ribbon = source.ribbonSemantics;
    if (this.ribbon) {
      this.ribbonStates = new WeakMap();
      this.attachToTransform = settings.attachRibbonsToTransform === true;
      this.sizeAffectsWidth = settings.sizeAffectsWidth === true;
      this.widthCurve = ValueGeneratorFromJSON(this.ribbon.width);
      this.lifetimeColor = ColorGeneratorFromJSON(this.ribbon.lifetimeColor);
      this.trailColor = ColorGeneratorFromJSON(this.ribbon.color);
      this.attachRibbon(system.onlyUsedByOther && settings.splitSubEmitterRibbons === true);
    } else {
      const width = system.behaviors.find(behavior => behavior.type === 'WidthOverLength');
      this.widthCurve = width?.width;
      // Quarks replaces the stored vertex size. The Unity curve multiplies it.
      if (width) width.update = () => {};
      this.lifetimeColor = system.behaviors.find(behavior => behavior.type === 'ColorOverLife')?.color;
      const inheritedColor = source.trailInheritParticleColor?.particleColorOverLifetime;
      const legacyColor = this.inheritColor && !headColor && inheritedColor
        ? ColorGeneratorFromJSON(inheritedColor) : null;
      this.headColor = this.inheritColor ? headColor : null;
      this.particleColor = this.headColor ?? legacyColor;
      this.trailColor = semantics.colorOverTrail ? ColorGeneratorFromJSON(semantics.colorOverTrail) : null;
      const holdsLifetime = source.ringBuffer?.mode === 'PauseUntilReplaced';
      this.history = attachHistory(system, semantics, settings, [legacyColor, this.trailColor], holdsLifetime);
    }
    this.tileRibbon = Boolean(this.ribbon) && settings.textureMode === 'Tile';
    this.lengthBasedPhase = settings.textureMode === 'Stretch' || this.tileRibbon;
    this.geometry = new BufferGeometry();
    this.mesh = new Mesh(this.geometry, info.material);
    this.mesh.frustumCulled = false;
    this.mesh.layers.mask = system.layers.mask;
    this.geometry.setDrawRange(0, 0);
    this.capacity = 0;
    this.color = new Vector4();
    this.tint = new Vector4();
    this.vertexColor = new Vector4();
    this.linearColor = source.vfxRenderer?.applyActiveColorSpace ? new Color() : null;
    this.tangent = new Vector3();
    this.right = new Vector3();
    this.normal = new Vector3();
    this.position = new Vector3();
    this.eye = new Vector3();
    this.emitterScale = new Vector3();
    runtime.add(this.mesh);
  }

  attachRibbon(splitRibbons) {
    const system = this.system;
    let order = 0;
    let parentBirth;
    if (splitRibbons) {
      const emit = system.emit.bind(system);
      system.emit = (delta, state, matrix, trigger) => {
        const previous = parentBirth;
        parentBirth = ribbonParentForEmission(state);
        try {
          return emit(delta, state, matrix, trigger);
        } finally {
          parentBirth = previous;
        }
      };
    }
    system.behaviors.push({
      type: 'LgpkgRibbonBirth',
      initialize: particle => {
        const memory = [];
        this.widthCurve.startGen(memory);
        this.lifetimeColor.startGen(memory);
        this.trailColor.startGen(memory);
        this.ribbonStates.set(particle, { memory, order: order++, parentBirth });
      },
      update() {}, frameUpdate() {}, reset() { order = 0; },
    });
    const { emissionOverTime, emissionOverDistance } = system;
    if (emissionOverTime instanceof ConstantValue && emissionOverTime.value > 0 &&
        emissionOverDistance instanceof ConstantValue && emissionOverDistance.value === 0) {
      // Keep the age of the leading point tied to completed emission intervals.
      const emit = system.emit.bind(system);
      system.emit = (delta, state, matrix, trigger) => state === system.emissionState
        ? emitCompletedIntervals(emit, delta, state, matrix, trigger) : emit(delta, state, matrix, trigger);
    }
  }

  ensureCapacity(vertices) {
    if (vertices <= this.capacity) return;
    this.capacity = Math.max(32, 2 ** Math.ceil(Math.log2(vertices)));
    // Free the old GPU buffers before replacing their attributes.
    this.geometry.dispose();
    for (const [name, size] of Object.entries(fields)) {
      this.geometry.setAttribute(name,
        new BufferAttribute(new Float32Array(this.capacity * size), size).setUsage(DynamicDrawUsage));
    }
    this.geometry.setIndex(new BufferAttribute(new Uint32Array(this.capacity * 3), 1).setUsage(DynamicDrawUsage));
  }

  historyStrips(count) {
    const system = this.system;
    const trails = [];
    for (let i = 0; i < count; i++) {
      const particle = system.particles[i];
      if (!particle.previous.length) continue;
      const transform = particle.parentMatrix ?? system.emitter.matrixWorld;
      const samples = [...particle.previous.values()];
      if (!particle.died) {
        const head = this.history.sample(particle);
        if (head.position.distanceToSquared(samples.at(-1).position) > coincidentPoints) samples.push(head);
      }
      if (samples.length < 2) continue;
      let length = 0;
      const points = samples.map(({ position, width }, index) => {
        if (index) length += position.distanceTo(samples[index - 1].position);
        const worldPosition = position.clone();
        if (!system.worldSpace && !this.history.worldSpace) worldPosition.applyMatrix4(transform);
        return { position: worldPosition, width, length };
      });
      trails.push({ particle, points, length });
    }
    return trails;
  }

  ribbonStrips(count) {
    const system = this.system;
    const states = this.ribbonStates;
    const trails = [];
    const groups = new Map();
    for (let i = 0; i < count; i++) {
      const particle = system.particles[i];
      const state = states.get(particle);
      if (particle.age >= particle.life || !state) continue;
      if (!groups.has(state.parentBirth)) groups.set(state.parentBirth, []);
      groups.get(state.parentBirth).push(particle);
    }
    for (const particles of groups.values()) {
      // Quarks recycles the particle array. Equal ages retain their emission order.
      particles.sort((a, b) => b.age - a.age || states.get(a).order - states.get(b).order);
      this.appendRibbonStrips(particles, trails);
    }
    return trails;
  }

  appendRibbonStrips(particles, trails) {
    const system = this.system;
    const stride = this.ribbon.count;
    const matrix = system.emitter.matrixWorld;
    this.emitterScale.setFromMatrixScale(matrix);
    const { x, y, z } = this.emitterScale;
    const hierarchyScale = x * y * z;
    for (let i = 0; i < stride && i < particles.length; i++) {
      const points = [];
      let length = 0;
      for (let j = i; j < particles.length; j += stride) {
        const particle = particles[j];
        const position = new Vector3().copy(particle.position);
        if (!system.worldSpace) position.applyMatrix4(particle.parentMatrix ?? matrix);
        if (points.length) {
          const distanceSq = position.distanceToSquared(points.at(-1).position);
          if (distanceSq <= coincidentPoints) continue;
          length += Math.sqrt(distanceSq);
        }
        const { x, y, z } = particle.size;
        const scale = system.worldSpace || particle.parentMatrix ? 1 : hierarchyScale;
        const width = this.sizeAffectsWidth ? Math.cbrt(Math.abs(x * y * z * scale)) : 1;
        points.push({ position, width, length, particle });
      }
      if (this.attachToTransform && points.length) {
        const youngest = points.at(-1);
        const anchor = new Vector3().setFromMatrixPosition(matrix);
        const distanceSq = youngest.position.distanceToSquared(anchor);
        if (distanceSq > coincidentPoints) {
          length += Math.sqrt(distanceSq);
          points.push({ ...youngest, position: anchor, length });
        }
      }
      if (points.length >= 2) trails.push({ points, length });
    }
  }

  sampleColor(particle, customData) {
    const age = particle.life > 0 ? Math.min(1, particle.age / particle.life) : 1;
    const custom = customData?.read(particle, age);
    const { memory } = (this.ribbonStates ?? this.history.states).get(particle);
    const curveMemory = this.ribbon ? memory : particle.memory;
    const color = this.color.set(1, 1, 1, 1);
    this.lifetimeColor?.genColor(curveMemory, color, age);
    if (this.inheritColor) color.multiply(this.ribbon ? particle.color : particle.startColor);
    if (this.particleColor)
      color.multiply(this.particleColor.genColor(this.headColor ? particle.memory : memory, this.tint, age));
    return { particle, age, custom, memory, curveMemory, color };
  }

  prepare(camera, worldToLocal, count, customData) {
    const trails = this.ribbon ? this.ribbonStrips(count) : this.historyStrips(count);
    const size = trails.reduce((total, trail) => total + 2 * trail.points.length, 0);
    this.ensureCapacity(size);
    this.mesh.visible = size > 0;
    if (!size) {
      this.geometry.setDrawRange(0, 0);
      return;
    }
    const attributes = this.geometry.attributes;
    const indices = this.geometry.index.array;
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    let index = 0;
    let vertex = 0;
    const [textureU, textureV] = this.ribbon?.textureScale ?? [1, 1];
    for (const { particle: owner, points, length } of trails) {
      const historyColor = owner && this.sampleColor(owner, customData);
      for (let i = 0; i < points.length; i++) {
        const row = points[i];
        const { particle, age, custom, memory, curveMemory, color } = historyColor ?? this.sampleColor(row.particle, customData);
        // Unity starts Ribbon UVs and curves at the oldest live point, and history trails at the newest.
        const progress = this.lengthBasedPhase && length > 0 ? row.length / length : i / (points.length - 1);
        const phase = this.ribbon ? progress : 1 - progress;
        const u = (this.tileRibbon ? row.length : phase) * textureU;
        const width = row.width * (this.widthCurve?.genValue(curveMemory, phase) ?? 1);
        const vertexColor = this.vertexColor.copy(color);
        if (this.trailColor)
          vertexColor.multiply(this.trailColor.genColor(memory, this.tint, phase));
        if (this.linearColor) {
          const linear = this.linearColor.setRGB(vertexColor.x, vertexColor.y, vertexColor.z).convertSRGBToLinear();
          vertexColor.set(linear.r, linear.g, linear.b, vertexColor.w);
        }
        this.tangent.copy(points[Math.min(i + 1, points.length - 1)].position)
          .sub(points[Math.max(i - 1, 0)].position).normalize();
        if (camera.isOrthographic) this.normal.setFromMatrixColumn(camera.matrixWorld, 2);
        else this.normal.copy(this.eye).sub(row.position).normalize();
        this.right.crossVectors(this.tangent, this.normal).normalize();
        for (let side = 0; side < 2; side++) {
          this.position.copy(row.position).addScaledVector(this.right, (side ? 1 : -1) * width * .5);
          this.position.applyMatrix4(worldToLocal);
          attributes.position.setXYZ(vertex + side, this.position.x, this.position.y, this.position.z);
        }
        this.normal.transformDirection(worldToLocal);
        this.tangent.transformDirection(worldToLocal);
        for (let side = 0; side < 2; side++) {
          const out = vertex + side;
          attributes.normal.setXYZ(out, this.normal.x, this.normal.y, this.normal.z);
          attributes.vfxMeshTangent.setXYZW(out, this.tangent.x, this.tangent.y, this.tangent.z, -1);
          attributes.vfxMeshUV0.setXYZW(out, u, (this.ribbon ? 1 - side : side) * textureV, 0, 0);
          attributes.vfxParticle.setXYZW(out, age, particle.life, particle.uvTile, particle.velocity.length());
          for (const [name, color] of [['vfxParticleColor', vertexColor], ['vfxCustom1', custom?.[0] ?? zero],
            ['vfxCustom2', custom?.[1] ?? zero]]) {
            attributes[name].setXYZW(out, color.x, color.y, color.z, color.w);
          }
        }
        if (i + 1 < points.length) {
          indices[index++] = vertex;
          indices[index++] = vertex + 1;
          indices[index++] = vertex + 2;
          indices[index++] = vertex + 2;
          indices[index++] = vertex + 1;
          indices[index++] = vertex + 3;
        }
        vertex += 2;
      }
    }
    this.geometry.setDrawRange(0, index);
    this.geometry.index.needsUpdate = true;
    for (const attribute of Object.values(attributes)) attribute.needsUpdate = true;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.info.material.dispose();
  }
}
