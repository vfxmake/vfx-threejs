const smooth = t => t * t * (3 - 2 * t);
const mix = (a, b, t) => a + (b - a) * t;

function latticeValue(x, y, z, seed) {
  let hash = seed ^ Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d);
  hash = Math.imul(hash ^ (hash >>> 16), 0x21f0aaad);
  hash = Math.imul(hash ^ (hash >>> 15), 0x735a2d97);
  return ((hash ^ (hash >>> 15)) >>> 0) / 2147483648 - 1;
}

function interpolatePlane(x, y, z, fx, fy, seed) {
  return mix(
    mix(latticeValue(x, y, z, seed), latticeValue(x + 1, y, z, seed), fx),
    mix(latticeValue(x, y + 1, z, seed), latticeValue(x + 1, y + 1, z, seed), fx), fy);
}

function spatialNoise(x, y, z, seed) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz);
  const lower = interpolatePlane(ix, iy, iz, fx, fy, seed);
  const upper = interpolatePlane(ix, iy, iz + 1, fx, fy, seed);
  return mix(lower, upper, fz);
}

function planarNoise(x, y, seed) {
  const ix = Math.floor(x), iy = Math.floor(y);
  return interpolatePlane(ix, iy, 0, smooth(x - ix), smooth(y - iy), seed);
}

function mediumAxisNoise(axis, second, third, firstSeed, secondSeed) {
  return (planarNoise(axis, second, firstSeed) + planarNoise(axis, third, secondSeed)) * Math.SQRT1_2;
}

function prepareNoisePositionField(behavior, field) {
  const { size, origin, spacing, frameStep, velocityScale, frames } = field;
  if (field.version !== 1 || !Number.isInteger(size) || size < 2 ||
      !Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isFinite) ||
      ![spacing, frameStep, velocityScale].every(value => Number.isFinite(value) && value > 0) ||
      !Array.isArray(frames) || !frames.length)
    throw new Error('Invalid Unity Noise position field.');
  const yStride = size * 3;
  const xStride = size * yStride;
  const samples = frames.map(encoded => {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    if (bytes.length !== size * xStride * 2) throw new Error('Invalid Unity Noise position field frame.');
    return new DataView(bytes.buffer);
  });
  const coordinate = (position, minimum) => Math.max(0, Math.min(size - 1, (position - minimum) / spacing));
  const cell = coordinate => Math.min(size - 2, Math.floor(coordinate));
  let elapsed = 0;
  let from = samples[0];
  let to = from;
  let fraction = 0;
  behavior.reset = () => { elapsed = 0; };
  behavior.frameUpdate = delta => {
    const time = Math.min(samples.length - 1, elapsed / frameStep);
    const index = Math.floor(time);
    from = samples[index];
    to = samples[index + 1] ?? from;
    fraction = time - index;
    elapsed += delta;
  };
  behavior.update = ({ position }, delta) => {
    // The samples use Unity's simulation coordinates and velocity units.
    const x = coordinate(position.x, origin[0]);
    const y = coordinate(position.y, origin[1]);
    const z = coordinate(-position.z, origin[2]);
    const ix = cell(x), iy = cell(y), iz = cell(z);
    const offset = (ix * xStride + iy * yStride + iz * 3) * 2;
    const sample = (data, axis) => {
      const plane = index => mix(
        mix(data.getInt16(index, true), data.getInt16(index + 6, true), z - iz),
        mix(data.getInt16(index + yStride * 2, true), data.getInt16(index + yStride * 2 + 6, true), z - iz),
        y - iy);
      const index = offset + axis * 2;
      return mix(plane(index), plane(index + xStride * 2), x - ix);
    };
    const velocity = axis => {
      const value = sample(from, axis);
      return from === to ? value : mix(value, sample(to, axis), fraction);
    };
    const distance = delta * velocityScale;
    position.x += velocity(0) * distance;
    position.y += velocity(1) * distance;
    position.z -= velocity(2) * distance;
  };
}

export function prepareSpatialNoise(system, data, field) {
  if (data?.schemaVersion !== 'unity_particle_quarks_exporter.noise.v1') return;
  const behavior = system.behaviors.find(({ type }) => type === 'Noise');
  if (!behavior) return;
  if (field) {
    prepareNoisePositionField(behavior, field);
    return;
  }
  const mode = data.positionMode;
  const ribbon = mode === 'mediumRibbonSpatialVelocity';
  const medium = mode === 'mediumSpatialVelocity' || ribbon;
  const local = mode === 'spatialVelocity';
  if (system.worldSpace ? mode !== 'mediumSpatialVelocity' && mode !== 'highWorldSpatialVelocity' : !local && !ribbon) return;
  // Calibrate the displacement of the paired-plane field for signed random strengths.
  const signedStrength = data.strengthX?.mode === 'twoConstants' && behavior.power.a < 0 && behavior.power.b > 0;
  const mediumVelocityScale = signedStrength ? 2.8 : 1.6;
  // Use the displacement measured in Unity's undamped local Ribbon samples.
  const velocityScale = ribbon ? 0.18 : medium ? mediumVelocityScale : local ? 2.6 : 1;
  const scrollSpeed = data.scrollSpeed.value.value;
  const seed = data.randomSeed;
  let scroll = 0;
  behavior.frameUpdate = delta => { scroll += delta * scrollSpeed; };
  const restart = system.restart.bind(system);
  system.restart = () => {
    scroll = 0;
    restart();
  };

  // Keep the stock initializer and its curve samples. Only replace the position update.
  behavior.update = (particle, delta) => {
    const { position, age, life, memory } = particle;
    const phase = age / life;
    const frequency = behavior.frequency.genValue(memory, phase);
    const step = velocityScale * behavior.power.genValue(memory, phase) *
      behavior.positionAmount.genValue(memory, phase) * delta;
    const x = position.x * frequency;
    const y = position.y * frequency + scroll;
    const z = -position.z * frequency;
    if (medium) {
      // Each component uses the two planes containing its axis. Fixed seeds share the field across emitters.
      position.x += mediumAxisNoise(x, y, z, 0xe31c12, 0x16c591) * step;
      position.y += mediumAxisNoise(y, z, x, 0xa1f807, 0x91e10) * step;
      position.z -= mediumAxisNoise(z, x, y, 0x9918af, 0x43ed45) * step;
      return;
    }
    position.x += spatialNoise(x, y, z, seed ^ 0xb64a7a41) * step;
    position.y += spatialNoise(x, y, z, seed ^ 0x529afb3d) * step;
    position.z -= spatialNoise(x, y, z, seed ^ 0x1e35a7bd) * step;
  };
}
