import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import { ConstantValue, EmitterMode, SubParticleEmitMode } from 'quarks.core';
import { isEmittingFromCollision } from './collision.mjs';
import { prepareSpatialNoise } from './particle-noise.mjs';
import { emitCompletedIntervals, particleStartDelay, skipTimeZeroBursts, usesWorldMeshHierarchy } from './particle-semantics.mjs';

const ribbonParentsByEmission = new WeakMap();

export function ribbonParentForEmission(state) {
  return ribbonParentsByEmission.get(state.matrix);
}

function trackRibbonParents(parent) {
  const births = new WeakMap();
  parent.behaviors.push({
    type: 'LgpkgRibbonParentBirth',
    initialize(particle) { births.set(particle, {}); },
    update() {}, frameUpdate() {}, reset() {},
  });
  return births;
}

function prepareBirthSizeSampling(child, emit) {
  const size = child.startSize;
  const sampleSize = size.genValue.bind(size);
  let parentPhase;
  if (size.type === 'vec3function') {
    size.genValue = (memory, target, phase) => sampleSize(memory, target, parentPhase ?? phase);
  } else {
    size.genValue = (memory, phase) => sampleSize(memory, parentPhase ?? phase);
  }
  return (delta, state, matrix, trigger) => {
    const previousPhase = parentPhase;
    parentPhase = trigger?.sizePhase;
    try {
      return emit(delta, state, matrix);
    } finally {
      parentPhase = previousPhase;
    }
  };
}

function prepareChildEmission(child, triggers, deathBirths) {
  const nativeEmit = child.emit.bind(child);
  const emit = child.startSize.type === 'value' ? nativeEmit : prepareBirthSizeSampling(child, nativeEmit);
  const toLocal = new Matrix4();
  const toCurrentWorld = new Matrix4();
  const childAxes = new Matrix4();
  const triggerPosition = new Vector3();
  const emitterScale = new Vector3();
  const birthPose = new Matrix4();
  const velocityBasis = new Matrix3();
  const rotationBasis = new Matrix4();
  const rotation = new Quaternion();
  const shapeOrientation = new Quaternion();
  const samplePose = new Matrix4();
  const samplePoint = new Vector3();

  function spawn(delta, state, pose, trigger, rebase) {
    const first = child.particleNum;
    if (trigger.completeIntervals) emitCompletedIntervals(emit, delta, state, pose, trigger);
    else emit(delta, state, pose, trigger);
    if (first === child.particleNum) return;
    if (rebase) {
      birthPose.multiplyMatrices(toLocal, pose);
      velocityBasis.setFromMatrix4(birthPose);
      if (!trigger.circleDistance)
        rotation.setFromRotationMatrix(rotationBasis.extractRotation(birthPose));
    }
    // Each spawn keeps its own position in child simulation space. The live
    // trigger matrix can continue along the parent particle's trajectory.
    for (let i = first; i < child.particleNum; i++) {
      const particle = child.particles[i];
      if (trigger.death) deathBirths.add(particle);
      if (trigger.size) {
        particle.startSize.multiply(trigger.size);
        particle.size.copy(particle.startSize);
      }
      if (trigger.color) {
        particle.startColor.multiply(trigger.color);
        particle.color.copy(particle.startColor);
      }
      if (rebase) {
        if (trigger.shapeRotation) {
          particle.position.applyQuaternion(trigger.shapeRotation);
          particle.velocity.applyQuaternion(trigger.shapeRotation);
        }
        particle.position.applyMatrix4(birthPose);
        if (!trigger.birthDirection) {
          particle.velocity.applyMatrix3(velocityBasis);
        } else if (trigger.birthDirection.lengthSq() > 0) {
          // Velocity-aligned point births take the trigger's direction at the
          // child's own speed. A stationary trigger leaves the default forward.
          particle.velocity.copy(trigger.birthDirection).transformDirection(toLocal).multiplyScalar(particle.startSpeed);
        }
        // Circle distance births keep their authored mesh rotation in child simulation space.
        if (!trigger.circleDistance && particle.rotation?.isQuaternion) particle.rotation.premultiply(rotation);
        // Local simulation and rendering now use the child emitter's own
        // transform, including its scale, just as for its standalone births.
        particle.parentMatrix = undefined;
      } else if (trigger.rebase) {
        particle.parentMatrix = pose.clone();
      }
    }
  }

  child.emit = (delta, state, matrix) => {
    const trigger = triggers.get(matrix);
    if (!trigger) return emit(delta, state, matrix);

    const emitterPose = child.emitter.matrixWorld;
    const circleDistance = trigger.circleDistance;
    // Quarks advances the parent once before processing the child's time-zero burst.
    let spawnPose = trigger.initialPose ?? matrix;
    // Delayed children should use the current pose when their clock starts.
    trigger.initialPose = null;
    if (trigger.useChildLocalAxes || circleDistance) {
      triggerPosition.setFromMatrixPosition(spawnPose);
      emitterScale.setFromMatrixScale(emitterPose);
      shapeOrientation.copy(child.emitter.parent.quaternion);
      if (circleDistance) {
        // Unity applies the child's Shape in the trigger's travel frame.
        shapeOrientation.premultiply(circleDistance.birthFacing ?? circleDistance.facing);
        circleDistance.birthFacing = null;
      }
      spawnPose = childAxes.compose(triggerPosition, shapeOrientation, emitterScale);
    } else if (trigger.useChildAxes) {
      spawnPose = childAxes.copy(emitterPose).copyPosition(spawnPose);
    }
    const rebase = trigger.rebase && emitterPose.determinant() !== 0;
    if (rebase) {
      toLocal.copy(emitterPose).invert();
      if (trigger.localDistance && state.previousWorldPos) {
        if (trigger.previousEmitterInverse && state.particle && trigger.births.get(state.particle) === trigger.birth) {
          // Measure the motion of the trigger relative to the child emitter.
          toCurrentWorld.multiplyMatrices(emitterPose, trigger.previousEmitterInverse);
          state.previousWorldPos.applyMatrix4(toCurrentWorld);
        } else {
          state.previousWorldPos.setFromMatrixPosition(matrix);
        }
      }
      if (trigger.localDistance) {
        trigger.previousEmitterInverse ??= new Matrix4();
        trigger.previousEmitterInverse.copy(toLocal);
      }
    } else if (trigger.localDistance) {
      trigger.previousEmitterInverse = null;
    }
    if (!circleDistance || !rebase) {
      spawn(delta, state, spawnPose, trigger, rebase);
      return;
    }

    // Advance the child clock and its scheduled burst. Sample distance births here
    // so each lands at its interval crossing instead of at a later simulation tick.
    const previous = state.previousWorldPos;
    state.previousWorldPos = undefined;
    spawn(delta, state, spawnPose, trigger, rebase);
    if (!previous) return;
    const current = state.previousWorldPos;
    const distance = previous.distanceTo(current);
    if (!(distance > 0 && Number.isFinite(distance))) return;
    const { spacing, remainder, capacity } = circleDistance;
    const total = remainder + distance;
    const count = Math.floor(total / spacing + 1e-8);
    circleDistance.remainder = Math.max(0, total - count * spacing);
    const accepted = Math.min(count, capacity - child.particleNum);
    if (accepted <= 0) return;
    // Outside the authored burst Unity samples Burst Spread from the first azimuth.
    const sampleState = { ...state, previousWorldPos: undefined, isBursting: true, burstParticleCount: 1 };
    samplePose.copy(spawnPose);
    for (let i = 1; i <= accepted; i++) {
      const fraction = Math.min(1, (i * spacing - remainder) / distance);
      samplePose.setPosition(samplePoint.lerpVectors(previous, current, fraction));
      sampleState.waitEmiting = 1;
      spawn(0, sampleState, samplePose, trigger, rebase);
    }
  };
}

function trackParticleBirths(behavior) {
  const births = new WeakMap();
  const initialize = behavior.initialize.bind(behavior);
  behavior.initialize = particle => {
    initialize(particle);
    births.set(particle, (births.get(particle) ?? 0) + 1);
  };
  return births;
}

function triggerPose(parent, behavior) {
  const setPose = behavior.setMatrixFromParticle.bind(behavior);
  const emitterInverse = new Matrix4();
  return (matrix, particle) => {
    setPose(matrix, particle);
    if (!parent.worldSpace && particle.parentMatrix) {
      // A linked local particle may be positioned relative to another emitter's trigger.
      matrix.premultiply(emitterInverse.copy(parent.emitter.matrixWorld).invert());
      matrix.premultiply(particle.parentMatrix);
    }
  };
}

function followWorldDistanceBirth(parent, behavior, child) {
  const births = trackParticleBirths(behavior);
  const triggerBirths = new WeakMap();
  const setPose = triggerPose(parent, behavior);
  const source = child.emitter.userData.lgpkg;
  const renderMode = source?.vfxRenderer?.head?.renderMode;
  const billboardHierarchy = source?.scalingMode === 'Hierarchy' && (renderMode === 0 || renderMode === 1);
  const childPose = billboardHierarchy || usesWorldMeshHierarchy(child) ? new Matrix4() : null;
  behavior.setMatrixFromParticle = (matrix, particle) => {
    setPose(matrix, particle);
    triggerBirths.set(matrix, births.get(particle));
  };
  behavior.frameUpdate = delta => {
    // The child can cycle several times while the triggering particle moves.
    // The native frame update removes its clock after the first child cycle.
    const clocks = behavior.subEmissions;
    let retained = 0;
    for (const state of clocks) {
      const particle = state.particle;
      if (!particle || particle.died || triggerBirths.get(state.matrix) !== births.get(particle))
        continue;
      setPose(state.matrix, particle);
      // Use the trigger's path with the child emitter's authored axes and scale.
      const pose = childPose?.copy(child.emitter.matrixWorld).copyPosition(state.matrix) ?? state.matrix;
      child.emit(delta, state, pose);
      clocks[retained++] = state;
    }
    clocks.length = retained;
  };
}

function endBirthClocksWithParent(behavior, triggers, births) {
  const update = behavior.frameUpdate.bind(behavior);
  behavior.frameUpdate = delta => {
    const clocks = behavior.subEmissions;
    let retained = 0;
    for (const state of clocks) {
      const particle = state.particle;
      if (!particle || particle.age >= particle.life || triggers.get(state.matrix)?.birth !== births.get(particle))
        continue;
      clocks[retained++] = state;
    }
    clocks.length = retained;
    update(delta);
  };
}

function keepLinkedClocks(parent, deathBehaviors, birthBehaviors) {
  if (deathBehaviors.length) {
    const update = parent.update.bind(parent);
    parent.update = delta => {
      const idle = !parent.paused && parent.emitEnded && parent.particleNum === 0;
      update(delta);
      if (!idle) return;
      // Native Quarks skips its behavior updates once the parent emitter is empty.
      // Continue clocks queued by Death so the last parent particle can still trigger its children.
      for (const behavior of deathBehaviors)
        if (behavior.subEmissions.length) behavior.frameUpdate(Math.min(delta, 0.1));
    };
  }
  const managed = [...deathBehaviors, ...birthBehaviors];
  if (managed.length) {
    const restart = parent.restart.bind(parent);
    parent.restart = () => {
      for (const behavior of managed) behavior.subEmissions.length = 0;
      restart();
    };
  }
}

function prepareLinkedBirthBursts(parent, behavior, child, fromCollision, deathBirths) {
  const collisionBirths = fromCollision ? new WeakSet() : null;
  const initialize = behavior.initialize.bind(behavior);
  behavior.initialize = (particle, system) => {
    initialize(particle, system);
    // Quarks reuses the particle object, including for direct emissions.
    deathBirths?.delete(particle);
    if (collisionBirths) {
      if (isEmittingFromCollision(parent)) collisionBirths.add(particle);
      else collisionBirths.delete(particle);
    }
  };
  const update = behavior.update.bind(behavior);
  behavior.update = (particle, delta) => {
    const first = behavior.subEmissions.length;
    update(particle, delta);
    const state = behavior.subEmissions[first];
    // A secondary Birth after Collision or Death can still emit its later bursts.
    if (state && (deathBirths?.has(particle) || collisionBirths?.has(particle)))
      skipTimeZeroBursts(child, state);
  };
}

export function prepareSubEmitters(systems) {
  const children = new Map();
  const deathBirths = new WeakSet();
  const deathTargets = new Set(systems.flatMap(system =>
    (system.emitter.userData.lgpkg?.subEmitterInheritance ?? [])
      .filter(link => link.mode === SubParticleEmitMode.Death).map(link => link.subParticleSystem)));
  const collisionTargets = new Set(systems.flatMap(system =>
    (system.emitter.userData.lgpkg?.collisionSubEmitters ?? []).map(link => link.subParticleSystem)));
  const forward = new Vector3();
  const right = new Vector3();
  const up = new Vector3();
  const worldUp = new Vector3(0, 1, 0);
  const alternateUp = new Vector3(0, 0, 1);
  const travelBasis = new Matrix4();
  for (const parent of systems) {
    const links = parent.emitter.userData.lgpkg?.subEmitterInheritance;
    if (!links?.length) continue;
    const behaviors = parent.behaviors.filter(behavior => behavior.type === 'EmitSubParticleSystem');
    const hasLifetimeVelocity = !parent.worldSpace &&
      parent.behaviors.some(behavior => behavior.type === 'LgpkgLifetimeVelocity');
    const deathBehaviors = [];
    const birthBehaviors = [];
    let ribbonParents;
    for (const [index, behavior] of behaviors.entries()) {
      const link = links[index];
      const emitter = behavior.subParticleSystem;
      if (link?.mode !== behavior.mode || !emitter || emitter.uuid !== link.subParticleSystem) continue;
      const birthLink = behavior.mode === SubParticleEmitMode.Birth;
      const deathLink = behavior.mode === SubParticleEmitMode.Death;
      if (deathLink) deathBehaviors.push(behavior);
      else if (!birthLink) continue;
      const child = emitter.system;
      const rate = child.emissionOverDistance;
      const timeRate = child.emissionOverTime;
      const source = emitter.userData.lgpkg;
      if (birthLink && source?.ribbonSemantics && source.trailModuleSource?.splitSubEmitterRibbons) {
        ribbonParents ??= trackRibbonParents(parent);
        const setPose = behavior.setMatrixFromParticle.bind(behavior);
        behavior.setMatrixFromParticle = (matrix, particle) => {
          setPose(matrix, particle);
          // Each emission matrix keeps its original parent birth even if the particle is recycled.
          if (!ribbonParentsByEmission.has(matrix)) ribbonParentsByEmission.set(matrix, ribbonParents.get(particle));
        };
      }
      const scheduledBursts = source?.scheduledBursts ?? [];
      const hasBursts = child.emissionBursts.length > 0 || scheduledBursts.length > 0;
      const collisionParent = collisionTargets.has(parent.emitter.uuid);
      const deathParent = deathTargets.has(parent.emitter.uuid);
      if (birthLink && (collisionParent || deathParent) &&
          (child.emissionBursts[0]?.time === 0 || scheduledBursts.some(row => row.time === 0)) &&
          particleStartDelay(child, source?.startDelay) === 0) {
        prepareLinkedBirthBursts(parent, behavior, child, collisionParent, deathParent ? deathBirths : null);
        birthBehaviors.push(behavior);
      }
      const timeDriven = !(timeRate instanceof ConstantValue) || timeRate.value > 0;
      const distanceDriven = !(rate instanceof ConstantValue) || rate.value > 0;
      const continuousBirth = birthLink && !hasBursts && (timeDriven || distanceDriven);
      const hasInheritance = link.inheritRotation || link.inheritColor || link.inheritSize ||
        link.inheritLifetime || link.inheritDuration;
      if (continuousBirth && child.worldSpace && child.looping && timeRate instanceof ConstantValue && timeRate.value === 0 &&
          !hasInheritance && rate instanceof ConstantValue && distanceDriven) {
        followWorldDistanceBirth(parent, behavior, child);
        birthBehaviors.push(behavior);
        continue;
      }
      const rebase = !child.worldSpace;
      const localDistance = birthLink && rebase && distanceDriven;
      if (!deathLink && child.worldSpace && !continuousBirth && !link.inheritColor && !link.inheritSize) continue;
      const shape = child.emitterShape;
      const [burst] = child.emissionBursts;
      const capacity = source?.particleCapacity?.maxParticles;
      const useCircleDistance = localDistance && !hasInheritance && !timeDriven && !child.looping &&
        rate instanceof ConstantValue && Number.isFinite(rate.value) && Number.isFinite(1 / rate.value) &&
        child.emissionBursts.length === 1 && burst.time === 0 && burst.cycle === 1 && !scheduledBursts.length &&
        !collisionTargets.has(parent.emitter.uuid) && emitter.parent && emitter.parent.parent === parent.emitter.parent &&
        source?.vfxRenderer?.head?.renderMode === 2 && source.vfxRenderer.alignment === 'Local' && !source.shapeSource &&
        !source.ringBuffer && Number.isInteger(capacity) && capacity >= 0 &&
        particleStartDelay(child, source.startDelay) === 0 && shape.type === 'circle' &&
        shape.mode === EmitterMode.Burst && shape.arc === 2 * Math.PI;
      const localBirth = birthLink && rebase && !localDistance;
      const followsBirthDirection = localBirth && source?.shapeSemantics?.distribution?.type === 'forwardPoint' &&
        source.vfxRenderer?.head?.renderMode === 2 && source.vfxRenderer.alignment === 'Velocity';
      const useChildLocalAxes = localBirth && emitter.parent && child.emissionBursts.length > 0 &&
        timeRate instanceof ConstantValue && timeRate.value === 0 && !hasInheritance;
      const usesMovingBirthShape = localBirth && !hasInheritance && hasLifetimeVelocity &&
        emitter.parent?.parent === parent.emitter.parent &&
        source?.vfxRenderer?.head?.renderMode === 0 &&
        source.shapeSemantics?.distribution?.type !== 'forwardPoint' &&
        particleStartDelay(child, source.startDelay) === 0;
      const childForward = usesMovingBirthShape ? new Vector3() : null;
      const sampleParentSize = localDistance && child.looping && child.startSize.type !== 'value' &&
        child.emissionBursts.length === 0 && timeRate instanceof ConstantValue && timeRate.value === 0;
      const completeIntervals = continuousBirth && timeRate instanceof ConstantValue && timeDriven &&
        rate instanceof ConstantValue && rate.value === 0;

      let triggers = children.get(child);
      if (!triggers) {
        triggers = new WeakMap();
        children.set(child, triggers);
        if (localDistance) prepareSpatialNoise(child, emitter.userData.lgpkg?.noise);
        prepareChildEmission(child, triggers, deathBirths);
      }
      const births = trackParticleBirths(behavior);
      const setPose = triggerPose(parent, behavior);
      behavior.setMatrixFromParticle = (matrix, particle) => {
        let trigger = triggers.get(matrix);
        const birth = births.get(particle);
        // Keep Death at its trigger pose. Quarks can reuse the parent while its emission clock is active.
        if (trigger && (deathLink || trigger.birth !== birth)) return;
        setPose(matrix, particle);
        const firstPose = !trigger;
        if (firstPose) {
          trigger = {
            birth, births, rebase, localDistance, completeIntervals, death: deathLink,
            initialPose: localBirth || useCircleDistance ? matrix.clone() : null,
            // Distance emission follows the trigger position even when the child keeps its own axes.
            useChildAxes: rebase && !link.inheritRotation,
            useChildLocalAxes,
            birthDirection: followsBirthDirection ? new Vector3() : null,
            circleDistance: useCircleDistance ? { spacing: 1 / rate.value, capacity, remainder: 0, facing: new Quaternion() } : null,
            color: birthLink && link.inheritColor ? particle.color.clone() : null,
            size: link.inheritSize ? particle.size.clone() : null,
            previousEmitterInverse: null,
          };
          triggers.set(matrix, trigger);
        } else {
          trigger.color?.copy(particle.color);
          trigger.size?.copy(particle.size);
        }
        if (trigger.birthDirection) {
          trigger.birthDirection.copy(particle.velocity);
          if (!parent.worldSpace)
            trigger.birthDirection.transformDirection(particle.parentMatrix ?? parent.emitter.matrixWorld);
        }
        if (trigger.circleDistance) {
          const distance = trigger.circleDistance;
          forward.copy(particle.velocity);
          if (!parent.worldSpace) forward.transformDirection(particle.parentMatrix ?? parent.emitter.matrixWorld);
          if (forward.lengthSq() > 1e-10) {
            // Unity's forward is -Z after reflection. Build a world-up frame around it.
            forward.normalize().negate();
            right.crossVectors(Math.abs(forward.y) < 0.9999 ? worldUp : alternateUp, forward).normalize();
            up.crossVectors(forward, right);
            distance.facing.setFromRotationMatrix(travelBasis.makeBasis(right, up, forward));
          } else {
            distance.facing.identity();
          }
          if (firstPose) distance.birthFacing = distance.facing.clone();
        }
        if (childForward) {
          const childRotation = emitter.parent.quaternion;
          childForward.set(0, 0, -1).applyQuaternion(childRotation);
          // With the parent moving along the child's authored forward axis,
          // Unity rotates the sampled Shape in child space before placing it.
          trigger.shapeRotation = !particle.parentMatrix &&
            childForward.dot(particle.velocity) > particle.velocity.length() * (1 - 1e-6)
            ? childRotation : null;
        }
        // A looping distance receiver samples its start size across the driving particle's lifetime.
        if (sampleParentSize && particle.life > 0) {
          trigger.sizePhase = Math.min(1, Math.max(0, particle.age / particle.life));
        }
      };
      if (continuousBirth || useCircleDistance) {
        endBirthClocksWithParent(behavior, triggers, births);
        birthBehaviors.push(behavior);
      }
    }
    keepLinkedClocks(parent, deathBehaviors, birthBehaviors);
  }
}
