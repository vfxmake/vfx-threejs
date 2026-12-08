import {
  Color, DynamicDrawUsage, Euler, Float32BufferAttribute, Group, InstancedBufferAttribute,
  InstancedMesh, Matrix4, Mesh, Quaternion, Vector3, Vector4,
} from 'three';
import { BaseBatchedRenderer, BatchedRenderer, VFXBatch } from 'three.quarks';
import { attachParticleCollision, prefabParticleCollisionWorld } from './collision.mjs';
import { attachCustomData } from './custom-data.mjs';
import { bindEnvironment } from './lighting.mjs';
import { prepareSpatialNoise } from './particle-noise.mjs';
import { prepareParticleRotation } from './particle-rotation.mjs';
import {
  particleStartDelay, prepareBillboardTilt, prepareColorBySpeed, prepareEdgeShape, prepareParticleFlip,
  prepareParticlePrewarm, prepareParticleSemantics,
  prepareParticleVelocity, prepareRingBuffer, prepareScheduledBursts, prepareShapeTransform, prepareSizeBySpeed,
  prepareTrailMeshRotation, prepareWorldMeshScale,
} from './particle-semantics.mjs';
import { makeDefaultTextures, makeStockVfxSlice, makeVfxMaterial } from './programs.mjs';
import { attachVfxControllers, standardAssetKey } from './standard-vfx.mjs';
import { randomState } from './replay.mjs';
import { prepareGridSheet, prepareSpriteSheet } from './sprite-sheet.mjs';
import { prepareSubEmitters } from './sub-emitters.mjs';
import { prepareTrailHeadColor, TrailDraw } from './trail.mjs';

const zAxis = new Vector3(0, 0, 1);
const yAxis = new Vector3(0, 1, 0);
const zero = new Vector4();
const particleColor = new Vector4(1, 1, 1, 1);
const sizeEpsilon = 1e-7;
const drawOrderStride = 65536;
const minUnitySortingOrder = -32768;

function drawRenderOrder({ material, queue }, sortingOrder) {
  if (!material.transparent) return queue * drawOrderStride + sortingOrder;

  // Unity's transparent pass uses sorting order before material queue. Stock
  // Quarks batches use the signed 16-bit sorting order directly.
  const rendererOrder = Math.floor(sortingOrder);
  const slotOrder = sortingOrder - rendererOrder;
  return (rendererOrder - minUnitySortingOrder + 1) * drawOrderStride + queue + slotOrder;
}

class SimulationBatch extends VFXBatch {
  constructor(settings) {
    super(settings);
    this.visible = false;
  }
  update() {}
  dispose() {
    this.settings.material.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

class SimulationRenderer extends BaseBatchedRenderer {
  clocks = new Map();
  createBatch(settings) { return new SimulationBatch(settings); }

  update(delta, driven) {
    for (const system of [...this.systemToBatchIndex.keys()]) {
      if (!driven.has(system) && this.systemToBatchIndex.has(system)) this.clocks.get(system).advance(delta);
    }
  }
}

function expandedAttribute(base, name, fallback) {
  const reference = base.getAttribute(name);
  const count = base.getAttribute('position').count;
  const data = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    data.set(fallback, i * 4);
    if (reference) {
      for (let j = 0; j < reference.itemSize && j < 4; j++)
        data[i * 4 + j] = reference.getComponent(i, j);
    }
  }
  return new Float32BufferAttribute(data, 4);
}

function copyDrawGeometry(base, range = null) {
  const geometry = base.clone();
  geometry.clearGroups();
  if (range) geometry.setDrawRange(range.start, range.count);
  for (const [target, source] of [['vfxMeshUV0', 'uv'], ['vfxMeshUV1', 'uv1'],
    ['vfxMeshUV2', 'uv2'], ['vfxMeshUV3', 'uv3']]) {
    geometry.setAttribute(target, expandedAttribute(base, source, [0, 0, 0, 0]));
  }
  geometry.setAttribute('vfxMeshTangent', expandedAttribute(base, 'tangent', [1, 0, 0, -1]));
  return geometry;
}

class ParticlePose {
  position = new Vector3();
  rotation = new Quaternion();
  scale = new Vector3();
  emitterScale = new Vector3();
  eulerRotation = new Quaternion();
  // Unity applies the authored Euler angles in extrinsic Z-X-Y order.
  billboardEuler = new Euler(0, 0, 0, 'YXZ');
  right = new Vector3();
  up = new Vector3();
  normal = new Vector3();
  velocity = new Vector3();
  viewPosition = new Vector3();
  basis = new Matrix4();
  matrix = new Matrix4();

  build(particle, system, head, config, camera, tilt, billboardAspect = 1, birth) {
    const parent = particle.parentMatrix ?? system.emitter.matrixWorld;
    this.position.copy(particle.position);
    this.scale.copy(particle.size);
    this.scale.set(
      Math.max(sizeEpsilon, this.scale.x), Math.max(sizeEpsilon, this.scale.y),
      Math.max(sizeEpsilon, this.scale.z));
    const rotation = particle.rotation;
    if (head.renderMode === 2) {
      if (rotation && typeof rotation === 'object') this.rotation.copy(rotation);
      else this.rotation.setFromAxisAngle(zAxis, rotation ?? 0);
      if (birth) {
        // Rebuild the mesh pose so the hierarchy scales along emitter axes.
        this.scale.divide(birth.scale);
        this.rotation.premultiply(this.eulerRotation.copy(birth.rotation).invert());
        this.basis.makeRotationFromQuaternion(birth.rotation).scale(birth.scale).setPosition(this.position);
        return this.matrix.makeRotationFromQuaternion(this.rotation).scale(this.scale).premultiply(this.basis);
      }
      if (!system.worldSpace && config.alignment === 'World') {
        // World alignment keeps the particle's rotation in world axes even in local simulation.
        this.position.applyMatrix4(parent);
        if (!particle.parentMatrix) this.scale.multiply(this.emitterScale.setFromMatrixScale(parent));
        return this.matrix.compose(this.position, this.rotation, this.scale);
      }
      if (config.alignment === 'View' || config.alignment === 'Facing') {
        if (!system.worldSpace) {
          this.position.applyMatrix4(parent);
          if (!particle.parentMatrix) this.scale.multiply(this.emitterScale.setFromMatrixScale(parent));
        }
        const cameraRotation = config.alignment === 'Facing'
          ? this.meshFacingRotation(camera) : camera.getWorldQuaternion(this.eulerRotation);
        this.rotation.premultiply(cameraRotation);
        return this.matrix.compose(this.position, this.rotation, this.scale);
      }
      if (!system.worldSpace && config.alignment === 'Velocity')
        return this.buildLocalVelocityMesh(parent, particle.velocity);
      this.matrix.compose(this.position, this.rotation, this.scale);
      return system.worldSpace ? this.matrix : this.matrix.premultiply(parent);
    }
    if (head.renderMode === 0 && config.alignment === 'Local' && !system.worldSpace && !particle.parentMatrix &&
        system.emitter.userData.lgpkg?.scalingMode === 'Hierarchy') {
      // Unity rotates the quad in emitter space before the hierarchy scales it.
      this.scale.y *= billboardAspect;
      this.matrix.compose(this.position, this.billboardRotation(rotation, tilt), this.scale).premultiply(parent);
      if (config.billboardSizeLimits) {
        this.position.setFromMatrixPosition(this.matrix);
        const width = this.right.setFromMatrixColumn(this.matrix, 0).length();
        const height = this.up.setFromMatrixColumn(this.matrix, 1).length();
        const factor = this.billboardSizeFactor(camera, config.billboardSizeLimits, Math.max(width, height));
        this.matrix.scale(this.emitterScale.setScalar(factor));
      }
      return this.matrix;
    }
    if (!system.worldSpace) {
      this.position.applyMatrix4(parent);
      if (!particle.parentMatrix) this.scale.multiply(this.emitterScale.setFromMatrixScale(parent));
    }
    this.scale.y *= billboardAspect;
    if (config.billboardSizeLimits) {
      const size = Math.max(this.scale.x, this.scale.y);
      this.scale.multiplyScalar(this.billboardSizeFactor(camera, config.billboardSizeLimits, size));
    }
    this.normal.setFromMatrixColumn(camera.matrixWorld, 2).normalize();
    this.up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    if (head.renderMode === 4) {
      this.normal.copy(yAxis);
      this.up.set(0, 0, -1);
      this.scale.x *= Math.SQRT1_2;
      this.scale.y *= Math.SQRT1_2;
    } else if (head.renderMode === 5) {
      this.up.copy(yAxis);
      this.normal.setY(0);
      if (this.normal.lengthSq() < 1e-8) this.normal.copy(zAxis);
      this.normal.normalize();
      this.scale.x *= Math.SQRT1_2;
      this.scale.y *= Math.SQRT1_2;
    } else if (config.alignment === 'Facing' && camera.isPerspectiveCamera) {
      this.normal.setFromMatrixPosition(camera.matrixWorld).sub(this.position).normalize();
    } else if (config.alignment === 'World') {
      this.normal.copy(zAxis);
      this.up.copy(yAxis);
    } else if (config.alignment === 'Local') {
      this.normal.setFromMatrixColumn(parent, 2).normalize();
      this.up.setFromMatrixColumn(parent, 1).normalize();
    }
    this.right.crossVectors(this.up, this.normal);
    if (this.right.lengthSq() < 1e-8) this.right.setFromMatrixColumn(camera.matrixWorld, 0);
    this.right.normalize();
    if (head.renderMode === 0 && config.alignment === 'Velocity') {
      // Unity uses the velocity as the unrotated billboard normal. The quad's
      // winding reverses the normal when reflecting Unity's Z axis.
      this.normal.copy(particle.velocity);
      if (!system.worldSpace) this.normal.transformDirection(parent);
      if (this.normal.lengthSq() === 0) this.normal.copy(zAxis);
      else this.normal.normalize().negate();
      this.right.crossVectors(this.normal, zAxis);
      if (this.right.lengthSq() === 0) this.right.set(1, 0, 0);
      else this.right.normalize();
      this.up.crossVectors(this.normal, this.right);
    } else if (head.renderMode === 1 || config.alignment === 'Velocity') {
      this.velocity.copy(particle.velocity);
      if (!system.worldSpace) this.velocity.applyMatrix4(parent).sub(this.emitterScale.setFromMatrixPosition(parent));
      const speed = this.velocity.length();
      if (speed > 1e-8) {
        this.up.copy(this.velocity).multiplyScalar(1 / speed);
        this.right.crossVectors(this.up, this.normal);
        if (this.right.lengthSq() < 1e-8) this.right.setFromMatrixColumn(camera.matrixWorld, 0);
        this.right.normalize();
      }
      if (head.renderMode === 1) {
        const centeredStretch = config.freeformStretching && config.rotateWithStretchDirection &&
          config.alignment === 'View' && config.cameraVelocityScale === 0;
        if (centeredStretch && config.velocityScale === 0) {
          return this.buildFreeformStretch(camera, config.lengthScale, speed);
        }
        const extent = this.scale.y * config.lengthScale + speed * config.velocityScale;
        const pivot = 2 * (config.stretchPivotY ?? 0) * this.scale.y;
        this.position.addScaledVector(this.up, centeredStretch ? pivot : pivot - 0.5 * extent);
        this.scale.y = Math.max(sizeEpsilon, Math.abs(extent));
        if (extent < 0) {
          this.up.negate();
          this.right.negate();
        }
      }
      this.normal.crossVectors(this.right, this.up).normalize();
    } else {
      this.up.crossVectors(this.normal, this.right).normalize();
    }
    this.basis.makeBasis(this.right, this.up, this.normal);
    this.rotation.setFromRotationMatrix(this.basis);
    // Vertical billboards keep their authored vertical axis in the render plane.
    if (head.renderMode !== 1 && head.renderMode !== 5)
      this.rotation.multiply(this.billboardRotation(rotation, tilt));
    return this.matrix.compose(this.position, this.rotation, this.scale);
  }

  billboardRotation(rotation, tilt) {
    if (tilt) return this.eulerRotation.setFromEuler(this.billboardEuler.set(tilt[0], tilt[1], rotation));
    if (rotation && typeof rotation === 'object') return this.eulerRotation.copy(rotation);
    return this.eulerRotation.setFromAxisAngle(zAxis, rotation ?? 0);
  }

  billboardSizeFactor(camera, [min, max], size) {
    const projectionWidth = Math.abs(camera.projectionMatrix.elements[0]);
    const depth = camera.isPerspectiveCamera
      ? -this.viewPosition.copy(this.position).applyMatrix4(camera.matrixWorldInverse).z : 1;
    if (depth <= 0 || projectionWidth <= 0 || size <= 0) return 1;
    const width = 2 * depth / projectionWidth;
    const limit = Math.max(min * width, Math.min(max * width, size));
    return Math.max(sizeEpsilon, limit) / size;
  }

  meshFacingRotation(camera) {
    // Unity mesh particles face the eye position with either camera projection.
    this.normal.setFromMatrixPosition(camera.matrixWorld).sub(this.position).normalize();
    this.up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    this.right.crossVectors(this.up, this.normal);
    if (this.right.lengthSq() <= 1e-8) return camera.getWorldQuaternion(this.eulerRotation);
    this.right.normalize();
    this.up.crossVectors(this.normal, this.right);
    this.basis.makeBasis(this.right, this.up, this.normal);
    return this.eulerRotation.setFromRotationMatrix(this.basis);
  }

  buildLocalVelocityMesh(parent, velocity) {
    // Unity aligns mesh +Z to world velocity. Mesh vertices already have Z reflected.
    this.normal.copy(velocity).transformDirection(parent).negate();
    this.basis.identity();
    if (this.normal.lengthSq() > 0) {
      this.right.crossVectors(yAxis, this.normal);
      if (this.right.lengthSq() < 1e-12) this.right.set(1, 0, 0);
      else this.right.normalize();
      this.up.crossVectors(this.normal, this.right);
      this.basis.makeBasis(this.right, this.up, this.normal);
    }
    this.basis.scale(this.emitterScale.setFromMatrixScale(parent));
    return this.matrix.makeRotationFromQuaternion(this.rotation).scale(this.scale)
      .premultiply(this.basis).setPosition(this.position.applyMatrix4(parent));
  }

  buildFreeformStretch(camera, lengthScale, speed) {
    if (camera.isPerspectiveCamera) {
      this.normal.setFromMatrixPosition(camera.matrixWorld).sub(this.position).normalize();
    }
    this.right.crossVectors(this.velocity, this.normal);
    if (this.right.lengthSq() < 1e-16) this.right.setFromMatrixColumn(camera.matrixWorld, 0);
    this.right.normalize();
    this.up.crossVectors(this.normal, this.right).normalize();
    if (speed > 1e-8) {
      // Stretch the camera-facing quad along velocity while keeping its center fixed.
      this.velocity.multiplyScalar(1 / speed);
      this.up.addScaledVector(this.velocity, (lengthScale - 1) * this.up.dot(this.velocity));
    }
    this.normal.crossVectors(this.right, this.up).normalize();
    return this.matrix.makeBasis(this.right, this.up, this.normal).scale(this.scale).setPosition(this.position);
  }
}

class HeadDraw {
  constructor(runtime, source, range, materialInfo, system, meshVariant) {
    this.runtime = runtime;
    this.source = source;
    this.range = range;
    this.info = materialInfo;
    this.system = system;
    this.meshVariant = meshVariant;
    this.mesh = null;
  }

  ensureCapacity(count) {
    if (!count || this.mesh?.instanceMatrix.count >= count) return;
    this.removeMesh();
    const geometry = copyDrawGeometry(this.source, this.range);
    const capacity = Math.max(16, 2 ** Math.ceil(Math.log2(count)));
    for (const name of ['vfxParticleColor', 'vfxCustom1', 'vfxCustom2', 'vfxParticle']) {
      geometry.setAttribute(name, new InstancedBufferAttribute(new Float32Array(4 * capacity), 4)
        .setUsage(DynamicDrawUsage));
    }
    const mesh = new InstancedMesh(geometry, this.info.material, capacity);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.layers.mask = this.system.layers.mask;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.runtime.add(mesh);
    this.mesh = mesh;
  }

  removeMesh() {
    const mesh = this.mesh;
    if (!mesh) return;
    mesh.removeFromParent();
    mesh.geometry.dispose();
    mesh.dispose();
    this.mesh = null;
  }

  dispose() {
    this.removeMesh();
    this.info.material.dispose();
  }
}

function ancestorsVisible(object) {
  for (let node = object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

function setVector(attribute, index, v) {
  attribute.setXYZW(index, v.x, v.y, v.z, v.w);
}

function orderedParticles(system, count, mode, camera, point, excludeDead) {
  if (!excludeDead && (mode === 'None' || count < 2)) return null;
  const indices = [];
  for (let index = 0; index < count; index++) {
    const particle = system.particles[index];
    if (excludeDead && particle.died) continue;
    let rank = 0;
    if (mode === 'OldestInFront' || mode === 'YoungestInFront') {
      rank = mode === 'OldestInFront' ? -particle.age : particle.age;
    } else if (mode !== 'None') {
      point.copy(particle.position);
      if (!system.worldSpace) point.applyMatrix4(particle.parentMatrix ?? system.emitter.matrixWorld);
      point.applyMatrix4(camera.matrixWorldInverse);
      rank = mode === 'Depth' ? -point.z : point.lengthSq();
    }
    indices.push({ index, rank });
  }
  return mode === 'None' ? indices : indices.sort((a, b) => b.rank - a.rank || a.index - b.index);
}

function prepareMeshSelection(system, meshes, seed) {
  if (!meshes?.length) return;
  const meshSeed = (seed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16)) ^ 0x7feb352d;
  const indices = new WeakMap();
  let random = randomState(meshSeed);
  system.behaviors.push({
    type: 'LgpkgMeshSelection',
    initialize(particle) {
      // Mesh selection has its own stream so the other birth samples stay the same.
      indices.set(particle, Math.floor(random.run(() => Math.random()) * meshes.length));
    },
    update() {},
    frameUpdate() {},
    reset() { random = randomState(meshSeed); },
  });
  return { indices, groups: meshes.map(() => []) };
}

function setupHead(runtime, system, binding, resources, defaults, spriteSheet, particleFlip) {
  const head = binding.head;
  if (!head) return [];
  let flipDefine;
  if (particleFlip) flipDefine = head.renderMode === 2 ? 'VFX_PARTICLE_MESH_FLIP' : 'VFX_PARTICLE_UV_FLIP';
  const draws = [];
  try {
    for (const [meshVariant, id] of (head.meshVariants ?? [head.geometry]).entries()) {
      const geometry = id ? resources.geometries[id] : system.instancingGeometry;
      if (!geometry) throw new Error('Missing VFX head geometry: ' + id);
      for (const slot of head.slots) {
        const source = resources.materials[slot.material];
        let material = source?.userData.lgpkgVfx;
        if (material?.shader === 'Lordgame/VFX/SurfaceOverlay' && geometry.boundingBox === null)
          geometry.computeBoundingBox();
        const geometryInfo = {
          ...head, sourceBounds: geometry.boundingBox,
          customData: system.emitter.userData.lgpkg?.customData,
          billboardLimits: system.emitter.userData.lgpkg?.postBillboardLimits,
          tiles: [Math.max(1, system.uTileCount), Math.max(1, system.vTileCount)],
          spriteSheet, spriteTexture: spriteSheet && resources.textures[spriteSheet.texture],
        };
        if (spriteSheet && material) {
          material = { ...material, textures: { ...material.textures,
            _MainTex: { texture: spriteSheet.texture, scale: [1, 1], offset: [0, 0] },
          } };
        }
        const info = material ? makeVfxMaterial(material, resources.textures, defaults, geometryInfo) :
          makeStockVfxSlice(source, slot.tint, defaults, geometryInfo);
        if (flipDefine) info.material.defines[flipDefine] = 1;
        const index = Math.min(slot.slot, geometry.groups.length - 1);
        const range = index < 0 ? null : geometry.groups[index];
        draws.push(new HeadDraw(runtime, geometry, range, info, system, meshVariant));
      }
    }
  } catch (error) {
    draws.forEach(draw => draw.dispose());
    throw error;
  }
  return draws;
}

export class VfxRuntime extends Group {
  constructor(effect, resources, { collisionWorld, standardPreview, audio } = {}) {
    super();
    this.effect = effect;
    const [prefabRoot] = effect.children;
    this.prefabRoot = effect.children.length === 1 && prefabRoot.userData.lgpkgInactivePrefabRoot ? prefabRoot : null;
    this.resources = resources;
    this.collisionWorld = collisionWorld;
    this.audio = audio;
    this.stock = new BatchedRenderer();
    this.simulation = new SimulationRenderer();
    this.defaults = makeDefaultTextures();
    this.add(effect, this.stock, this.simulation);
    this.systems = [];
    this.initialPrewarms = new Map();
    this.driven = new Map();
    this.emissionStates = new WeakMap();
    this.custom = [];
    this.staticDraws = new Set();
    this.instances = new Set();
    this.time = 0;
    this.pose = new ParticlePose();
    this.linearParticleColor = new Color();
    this.viewport = new Vector4();
    this.worldToRuntime = new Matrix4();
    this.sortPosition = new Vector3();
    this.drawPosition = new Vector3();
    try {
      const emitters = new Map();
      const colliders = [];
      effect.traverse(node => {
        if (node.type === 'ParticleEmitter') emitters.set(node.uuid, node.system);
        if (node.userData.lgpkgParticleCollisionQuad) colliders.push(node);
      });
      if (colliders.length)
        this.prefabParticleWorld = prefabParticleCollisionWorld(colliders, () => this.collisionWorld);
      effect.traverse(node => {
        const surface = node.userData.lgpkgVfxSurface;
        if (surface) {
          if (surface.version !== 1 || !node.isMesh || !surface.slots.length)
            throw new Error('Invalid VFX static renderer binding.');
          node.material.visible = false;
          for (const [index, { slot, material, tint }] of surface.slots.entries()) {
            const source = resources.materials[material];
            this.attachSurface(node, source?.userData.lgpkgVfx, resources.textures, {
              slot, order: (surface.sortingOrder ?? 0) + index / surface.slots.length,
              source, tint,
            });
          }
        }
        if (node.type !== 'ParticleEmitter') return;
        const system = node.system;
        const source = node.userData.lgpkg;
        if (source?.extendedPrewarm) {
          const prewarm = prepareParticlePrewarm(system, source.extendedPrewarm.seconds);
          if (!particleStartDelay(system, source.startDelay) && (source.simulationSpeed?.value ?? 1) > 0)
            this.initialPrewarms.set(system, prewarm);
        }
        if (source?.noisePositionField || system.worldSpace || source?.ribbonSemantics)
          prepareSpatialNoise(system, source?.noise, source?.noisePositionField);
        prepareEdgeShape(system, source?.shapeSemantics?.distribution);
        let binding = source?.vfxRenderer;
        if (binding && (source.stretchPivotY !== undefined || source.billboardSizeLimits))
          binding = { ...binding, stretchPivotY: source.stretchPivotY, billboardSizeLimits: source.billboardSizeLimits };
        const trailMeshHead = binding?.head?.renderMode === 2 && Boolean(binding.trail) && !source.ribbonSemantics;
        const headColor = trailMeshHead ? prepareTrailHeadColor(system, source.particleHeadColorOverLifetime) : null;
        prepareParticleVelocity(system, source, Boolean(binding));
        if (source) {
          prepareColorBySpeed(system);
          prepareSizeBySpeed(system);
        }
        const rotation = source && prepareParticleRotation(system, source, trailMeshHead);
        // Capture actual births inside the capacity and ring-buffer wrappers.
        const worldMeshScale = prepareWorldMeshScale(system);
        if (source?.collision && source.collisionPlanes?.length !== 0) {
          const planes = source.collisionPlanes?.map(uuid => {
            const plane = effect.getObjectByProperty('uuid', uuid);
            if (!plane) throw new Error(`Missing particle collision plane: ${uuid}`);
            return plane;
          });
          const links = (source.collisionSubEmitters ?? []).map(link => ({ ...link, child: emitters.get(link.subParticleSystem) }));
          attachParticleCollision(system, source.collision, links, () => this.prefabParticleWorld ?? this.collisionWorld, (point, normal) => {
            this.dispatchEvent({ type: 'particlecollision', emitter: node, point, normal });
          }, planes);
        }
        if (source?.ringBuffer) prepareRingBuffer(system, source.ringBuffer, source.particleCapacity?.maxParticles, trailMeshHead);
        prepareScheduledBursts(system, source?.scheduledBursts);
        this.systems.push(system);
        if (!binding) {
          prepareShapeTransform(system, source);
          if (source?.rendererHidden) {
            node.visible = false;
            this.simulation.clocks.set(system, prepareParticleSemantics(system, source));
            this.simulation.addSystem(system);
          } else {
            this.stock.addSystem(system);
          }
          return;
        }
        if (binding.version !== 1) throw new Error('Unsupported VFX Renderer binding version.');
        const customData = attachCustomData(system, source.customData);
        const particleFlip = prepareParticleFlip(system, binding, source.randomSeed);
        const billboardAspect = binding.head?.renderMode === 0 ? source.textureSheetAnimation?.billboardAspect : undefined;
        const meshSelection = prepareMeshSelection(system, binding.head?.meshVariants, source.randomSeed);
        const record = {
          system, binding, draws: [], customData, particleFlip, trail: null, billboardAspect, worldMeshScale,
          meshSelection, headDepths: [],
        };
        this.custom.push(record);
        prepareGridSheet(system, source.textureSheetAnimation);
        record.spriteSheet = binding.head && prepareSpriteSheet(system, source.textureSheetAnimation);
        record.draws = setupHead(this, system, binding, resources, this.defaults, record.spriteSheet, particleFlip);
        if (binding.trail) {
          const sourceMaterial = resources.materials[binding.trail.material];
          const material = sourceMaterial?.userData.lgpkgVfx;
          const geometryInfo = { renderMode: 3, vertexStreams: binding.trail.vertexStreams, tiles: [1, 1] };
          const info = material ? makeVfxMaterial(material, resources.textures, this.defaults, geometryInfo) :
            makeStockVfxSlice(sourceMaterial, binding.trail.tint, this.defaults, geometryInfo);
          record.trail = new TrailDraw(this, info, system, source, headColor);
        }
        this.simulation.clocks.set(system, prepareParticleSemantics(system, source));
        if (trailMeshHead) prepareTrailMeshRotation(system, rotation.start);
        if (prepareShapeTransform(system, source) && binding.alignment === 'View') {
          // Shape-aligned mesh rotations are already expressed in particle simulation space.
          record.binding = { ...binding, alignment: 'Local' };
        }
        if (binding.head?.renderMode === 0)
          record.billboardTilts = prepareBillboardTilt(system, source, rotation.flipSign, rotation.billboardTilts);
        this.simulation.addSystem(system);
      });
      prepareSubEmitters(this.systems);
      this.standard = attachVfxControllers(this, effect.userData.lgpkgStandardVfx, resources, standardPreview);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  manageParticle(system) {
    if (this.driven.has(system)) return this.driven.get(system);
    const update = system.update.bind(system);
    const custom = this.simulation.clocks.get(system);
    let driving = false;
    const seed = system.emitter.userData.lgpkg?.randomSeed ?? Number.parseInt(system.emitter.uuid.slice(0, 8), 16);
    let random = randomState(seed);
    system.update = delta => { if (driving) update(delta); };
    const controller = {
      reset(nextSeed = seed) {
        random = randomState(nextSeed);
        random.run(() => system.restart());
        custom?.reset(nextSeed);
        system.emissionState.previousWorldPos = undefined;
        system.emissionState.travelDistance = 0;
        for (const behavior of system.behaviors)
          if (behavior.type === 'EmitSubParticleSystem') behavior.subEmissions.length = 0;
      },
      advance(delta) {
        if (delta <= 0) return;
        driving = true;
        try {
          random.run(() => {
            while (delta > 1e-8) {
              const step = Math.min(delta, 1 / 50);
              if (custom) custom.advance(step);
              else update(step);
              delta -= step;
            }
          });
        } finally { driving = false; }
      },
    };
    this.driven.set(system, controller);
    return controller;
  }

  setParticleEmission(system, active) {
    if (!system) return;
    if (!this.emissionStates.has(system)) this.emissionStates.set(system, system.onlyUsedByOther);
    system.onlyUsedByOther = active ? this.emissionStates.get(system) : true;
  }

  releaseHost(host) {
    host.visible = false;
    const belongsToHost = object => {
      for (let node = object; node; node = node.parent) if (node === host) return true;
      return false;
    };
    for (const system of this.systems) {
      if (!belongsToHost(system.emitter)) continue;
      system.pause();
      system.particleNum = 0;
    }
    for (const entry of this.instances) {
      if (!belongsToHost(entry.runtime)) continue;
      entry.runtime.dispose();
      this.instances.delete(entry);
    }
    this.standard?.release?.(host);
    host.removeFromParent();
  }

  attachSurface(target, binding, textures, { slot, order = 0, source, tint } = {}) {
    if (this.disposed || !target?.isMesh || !target.geometry.getAttribute('position'))
      throw new Error('A VFX surface requires a live runtime and a target mesh.');
    const base = target.geometry;
    const group = slot == null || base.groups.length === 0 ? null :
      base.groups[Math.min(slot, base.groups.length - 1)];
    if (base.boundingBox === null) base.computeBoundingBox();
    const geometryInfo = {
      tiles: [1, 1], sourceBounds: base.boundingBox,
    };
    const info = binding ? makeVfxMaterial(binding, textures, this.defaults, geometryInfo) :
      makeStockVfxSlice(source, tint, this.defaults, geometryInfo);
    const geometry = copyDrawGeometry(base, group);
    geometry.setAttribute('vfxParticleColor', expandedAttribute(base, 'color', [1, 1, 1, 1]));
    const mesh = new Mesh(geometry, info.material);
    mesh.frustumCulled = false;
    mesh.renderOrder = drawRenderOrder(info, order);
    mesh.layers.mask = target.layers.mask;
    target.add(mesh);
    const draw = { info, mesh };
    this.staticDraws.add(draw);
    draw.dispose = () => {
      if (!this.staticDraws.delete(draw)) return;
      mesh.removeFromParent();
      geometry.dispose();
      info.material.dispose();
    };
    return draw;
  }

  spawnStandardEffect(reference, position, lifetime, rotation, parent) {
    const key = typeof reference === 'string' ? reference : standardAssetKey(reference);
    const resources = this.resources.external?.get(key);
    if (!resources) return;
    const effect = resources.create();
    const [prefabRoot] = effect.children;
    if (effect.children.length === 1) {
      // The runtime applies the spawn pose outside the converter's wrapper group.
      // Clear the corresponding Prefab root transforms on this instance.
      prefabRoot.position.set(0, 0, 0);
      if (rotation) prefabRoot.quaternion.identity();
    }
    const runtime = new VfxRuntime(effect, resources, { collisionWorld: this.collisionWorld, audio: this.audio });
    const anchor = parent ?? this;
    runtime.position.copy(anchor.worldToLocal(position.clone()));
    if (rotation) runtime.quaternion.copy(anchor.getWorldQuaternion(new Quaternion()).invert().multiply(rotation));
    anchor.add(runtime);
    const end = lifetime > 0 ? this.time + lifetime : Infinity;
    this.instances.add({ runtime, end });
    return runtime;
  }

  prewarm() {
    if (this.prefabRoot?.visible === false) return;
    for (const [system, prewarm] of this.initialPrewarms) {
      if (this.driven.has(system) || !prewarm()) continue;
      const batch = this.stock.systemToBatchIndex.get(system);
      if (batch !== undefined) this.stock.batches[batch].update();
    }
  }

  update(delta, unscaledDelta = delta) {
    if (this.prefabRoot?.visible === false) return;
    this.updateWorldMatrix(true, false);
    this.effect.updateWorldMatrix(false, true);
    for (const update of this.standard.updates) update(this.time + delta, delta, unscaledDelta);
    if (this.standard.updates.length) this.effect.updateWorldMatrix(false, true);
    this.prefabParticleWorld?.update();
    for (const sample of this.standard.sampleTrails) sample(this.time + delta);
    for (const entry of this.instances) {
      if (this.time < entry.end) entry.runtime.update(delta, unscaledDelta);
      else { entry.runtime.dispose(); this.instances.delete(entry); }
    }
    this.stock.update(delta);
    this.simulation.update(delta, this.driven);
    this.time += delta;
  }

  hasShaderDraws() {
    return this.custom.length > 0 || this.staticDraws.size > 0 ||
      [...this.instances].some(({ runtime }) => runtime.hasShaderDraws());
  }

  needsSceneCapture() {
    return this.systems.some(system => system.softParticles) ||
      [...this.instances].some(({ runtime }) => runtime.needsSceneCapture()) ||
      this.allDraws().some(draw => draw.info.sceneColor || draw.info.depth);
  }

  hasOpaqueColorConsumer() {
    return this.allDraws().some(({ info }) => info.sceneColor && !info.material.transparent);
  }

  hasTransparentSceneConsumer() {
    return this.systems.some(system => system.softParticles) ||
      [...this.instances].some(({ runtime }) => runtime.hasTransparentSceneConsumer()) ||
      this.allDraws().some(({ info }) => info.depth || (info.sceneColor && info.material.transparent));
  }

  allDraws() {
    return [...this.staticDraws, ...this.custom.flatMap(({ draws, trail }) => trail ? [...draws, trail] : draws),
      ...[...this.instances].flatMap(({ runtime }) => runtime.allDraws())];
  }

  setSceneInputs(background, opaque = background) {
    if (this.stock.depthTexture !== opaque.depth) this.stock.setDepthTexture(opaque.depth);
    for (const { runtime } of this.instances) runtime.setSceneInputs(background, opaque);
    for (const { info } of this.allDraws()) {
      const input = info.sceneColor && !info.material.transparent ? background : opaque;
      info.material.uniforms.vfxSceneColor.value = input.color;
      info.material.uniforms.vfxSceneDepth.value = input.depth;
    }
  }

  orderDraws(camera) {
    const entries = [];
    for (const { system, binding, draws, trail, headDepths } of this.custom) {
      const bias = binding.sortingFudge ?? 0;
      for (const draw of draws) {
        if (draw.mesh?.count)
          entries.push({ draw, order: drawRenderOrder(draw.info, system.renderOrder), depth: headDepths[draw.meshVariant] + bias });
      }
      if (trail?.mesh.visible) {
        const depth = -this.drawPosition.setFromMatrixPosition(system.emitter.matrixWorld)
          .applyMatrix4(camera.matrixWorldInverse).z + bias;
        entries.push({ draw: trail, order: drawRenderOrder(trail.info, system.renderOrder), depth });
      }
    }
    entries.sort((a, b) => {
      const transparent = a.draw.info.material.transparent;
      return a.order - b.order || Number(transparent) - Number(b.draw.info.material.transparent) ||
        (transparent ? b.depth - a.depth : a.depth - b.depth);
    });
    entries.forEach(({ draw, order }, index) => {
      // Break ties by source order after camera depth, independent of GPU buffer allocation.
      draw.mesh.renderOrder = order + (index + 1) / (entries.length + 1);
    });
  }

  prepare(camera, renderer, scene, shaderTime = this.time) {
    if (this.prefabRoot) this.stock.visible = this.prefabRoot.visible;
    this.updateWorldMatrix(true, false);
    this.effect.updateWorldMatrix(false, true);
    this.worldToRuntime.copy(this.matrixWorld).invert();
    camera.updateWorldMatrix(true, false);
    renderer.getCurrentViewport(this.viewport);
    for (const prepare of this.standard.prepare) prepare(camera, this.viewport);
    this.effect.updateWorldMatrix(false, true);
    this.prewarm();
    for (const { runtime } of this.instances) runtime.prepare(camera, renderer, scene);
    for (const record of this.custom) {
      const { system, binding, draws, customData, particleFlip, trail, billboardTilts, spriteSheet, billboardAspect,
        worldMeshScale, meshSelection, headDepths } = record;
      const count = ancestorsVisible(system.emitter) ? system.particleNum : 0;
      trail?.prepare(camera, this.worldToRuntime, count, customData);
      if (!draws.length) continue;
      const order = orderedParticles(system, count, binding.sortMode ?? 'None', camera, this.sortPosition, Boolean(trail));
      const visibleCount = order?.length ?? count;
      if (meshSelection) {
        const { groups, indices } = meshSelection;
        for (const group of groups) group.length = 0;
        for (let i = 0; i < visibleCount; i++) {
          const index = order?.[i].index ?? i;
          groups[indices.get(system.particles[index]) ?? 0].push(index);
        }
      }
      let measuredVariant = -1;
      for (const draw of draws) {
        const group = meshSelection?.groups[draw.meshVariant];
        const headCount = group?.length ?? visibleCount;
        draw.ensureCapacity(headCount);
        const mesh = draw.mesh;
        if (!mesh) continue;
        mesh.count = headCount;
        if (!headCount) continue;
        const color = mesh.geometry.getAttribute('vfxParticleColor');
        const custom1 = mesh.geometry.getAttribute('vfxCustom1');
        const custom2 = mesh.geometry.getAttribute('vfxCustom2');
        const state = mesh.geometry.getAttribute('vfxParticle');
        const measureDepth = draw.meshVariant !== measuredVariant;
        measuredVariant = draw.meshVariant;
        let totalDepth = 0;
        for (let i = 0; i < headCount; i++) {
          const particle = system.particles[group?.[i] ?? order?.[i].index ?? i];
          const pose = this.pose.build(particle, system, binding.head, binding, camera,
            billboardTilts?.get(particle), billboardAspect, worldMeshScale?.get(particle));
          if (measureDepth)
            totalDepth -= this.drawPosition.setFromMatrixPosition(pose).applyMatrix4(camera.matrixWorldInverse).z;
          mesh.setMatrixAt(i, pose.premultiply(this.worldToRuntime));
          const age = particle.life > 0 ? Math.min(1, particle.age / particle.life) : 1;
          const values = customData?.read(particle, age);
          const tint = particle.color ?? particleColor;
          if (binding.applyActiveColorSpace) {
            const linear = this.linearParticleColor.setRGB(tint.x, tint.y, tint.z).convertSRGBToLinear();
            color.setXYZW(i, linear.r, linear.g, linear.b, tint.w);
          } else setVector(color, i, tint);
          setVector(custom1, i, values?.[0] ?? zero);
          setVector(custom2, i, values?.[1] ?? zero);
          const tile = spriteSheet ? spriteSheet.frame(particle) : particle.uvTile;
          // The last lane holds the three flip bits without consuming another attribute location.
          state.setXYZW(i, age, particle.life, tile, particleFlip?.(particle) ?? 0);
        }
        // Emission origins can be outside the visible stroke. Order the head
        // draw by the current particle positions, then apply the source bias.
        if (measureDepth) headDepths[draw.meshVariant] = totalDepth / headCount;
        for (const attribute of [mesh.instanceMatrix, color, custom1, custom2, state])
          attribute.needsUpdate = true;
      }
    }
    this.orderDraws(camera);
    for (const { info } of [...this.staticDraws, ...this.custom.flatMap(({ draws, trail }) => trail ? [...draws, trail] : draws)]) {
      const uniforms = info.material.uniforms;
      uniforms.vfxTime.value = shaderTime;
      uniforms.vfxViewport.value.copy(this.viewport);
      uniforms.vfxInverseProjection.value = camera.projectionMatrixInverse;
      if (info.material.lights) bindEnvironment(uniforms, scene);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const clean of this.standard?.cleanups ?? []) clean();
    for (const { runtime } of this.instances) runtime.dispose();
    this.instances.clear();
    for (const { draws, customData, trail, spriteSheet } of this.custom) {
      draws.forEach(draw => draw.dispose());
      customData?.dispose();
      trail?.dispose();
      spriteSheet?.dispose();
    }
    for (const system of this.systems) system.dispose();
    for (const batch of this.stock.batches) {
      batch.material.dispose();
      batch.dispose();
    }
    for (const batch of this.simulation.batches) batch.dispose();
    this.simulation.clocks.clear();
    this.initialPrewarms.clear();
    this.driven.clear();
    for (const { mesh, info } of this.staticDraws) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      info.material.dispose();
    }
    this.staticDraws.clear();
    for (const texture of Object.values(this.defaults)) texture.dispose();
    this.removeFromParent();
    this.clear();
  }
}
