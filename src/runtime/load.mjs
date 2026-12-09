import { QuarksLoader } from 'three.quarks';
import { parsePackedGeometries } from './packed-geometry.mjs';
import { standardAssetKey, standardReferences } from './standard-vfx.mjs';
import {
  CubeTexture, CubeTextureLoader, DataTexture, HalfFloatType, LinearFilter, LoadingManager,
  ImageLoader, LinearMipmapLinearFilter, LinearMipmapNearestFilter, NearestFilter,
  NearestMipmapNearestFilter, RGBAFormat, Source, SRGBColorSpace,
} from 'three';

function loadHdrImage(archive, base, { path, width, height, mipCount }) {
  if (!/^textures\/[0-9a-f]{64}\.rgba16f$/.test(path) || !Number.isInteger(width) || width < 1 ||
      !Number.isInteger(height) || height < 1 || !Number.isInteger(mipCount) || mipCount < 1 ||
      mipCount > 1 + Math.floor(Math.log2(Math.max(width, height))))
    throw new Error('Invalid HDR texture descriptor.');
  const raw = new Uint16Array(archive.bytes(new URL(path, base)));
  const levels = [];
  let offset = 0;
  for (let mip = 0; mip < mipCount; mip++) {
    const end = offset + width * height * 4;
    levels.push({ data: raw.subarray(offset, end), width, height });
    offset = end;
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
  }
  if (offset !== raw.length) throw new Error('Invalid HDR texture byte length.');
  return levels;
}

async function loadTextureMips(texture, paths, base, manager) {
  if (!texture?.image || !Array.isArray(paths)) throw new Error('Invalid source texture mip chain.');
  const loader = new ImageLoader(manager);
  const levels = await Promise.all(paths.map(path => {
    if (!/^textures\/[0-9a-f]{64}\.png$/.test(path)) throw new Error('Invalid source texture mip path.');
    return loader.loadAsync(new URL(path, base).href);
  }));
  let { width, height } = texture.image;
  for (const level of levels) {
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
    if (level.width !== width || level.height !== height)
      throw new Error('Invalid source texture mip dimensions.');
  }
  if (width !== 1 || height !== 1) throw new Error('Incomplete source texture mip chain.');
  texture.mipmaps = [texture.image, ...levels];
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
}

async function loadCubemap(archive, base, data, manager) {
  const urls = data.faces.map(path => new URL(path, base));
  if (urls.length !== 6) throw new Error('Expected six Cubemap faces.');
  let texture;
  if (data.format === 'png') {
    texture = await new CubeTextureLoader(manager).loadAsync(urls.map(url => url.href));
    texture.colorSpace = SRGBColorSpace;
    if (texture.images.some(image => image.width !== data.size || image.height !== data.size)) {
      texture.dispose();
      throw new Error('Cubemap face dimensions do not match its descriptor.');
    }
  } else if (data.format === 'rgba16f') {
    const faces = urls.map(url => {
      const buffer = archive.bytes(url);
      if (buffer.byteLength !== data.size * data.size * 8)
        throw new Error('Invalid HDR Cubemap face length.');
      const raw = new Uint16Array(buffer);
      const values = new Uint16Array(raw.length);
      const width = data.size * 4;
      for (let row = 0; row < data.size; row++)
        values.set(raw.subarray(row * width, (row + 1) * width), (data.size - 1 - row) * width);
      return new DataTexture(values, data.size, data.size, RGBAFormat, HalfFloatType);
    });
    texture = new CubeTexture(faces);
    texture.type = HalfFloatType;
  } else {
    throw new Error('Unsupported Cubemap encoding: ' + data.format);
  }
  texture.generateMipmaps = data.size > 1;
  const minFilters = [NearestMipmapNearestFilter, LinearMipmapNearestFilter, LinearMipmapLinearFilter];
  texture.magFilter = data.filter === 0 ? NearestFilter : LinearFilter;
  texture.minFilter = texture.generateMipmaps ? minFilters[data.filter ?? 1] : texture.magFilter;
  texture.anisotropy = data.aniso ?? 1;
  texture.needsUpdate = true;
  return texture;
}

function loadAudio(archive, target) {
  const descriptor = archive.json(target);
  const bytes = archive.bytes(new URL('audio.pcm', target));
  const { frames, channels, sampleRate, encoding } = descriptor;
  if (encoding !== 'f32le' || !Number.isInteger(frames) || frames <= 0 ||
      !Number.isInteger(channels) || channels < 1 || channels > 8 ||
      !Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 192000 ||
      bytes.byteLength > 32 * 1024 * 1024 || bytes.byteLength !== frames * channels * 4)
    throw new Error('Invalid VFX audio format or length.');
  return { ...descriptor, bytes };
}

export async function loadEffectResources(archive, address, signal, ancestors = new Set()) {
  signal.throwIfAborted();
  const source = archive.json(address);
  const layout = source.lgpkgResources;
  if (layout && layout.version !== 1) throw new Error('Unsupported VFX resource layout.');
  const base = layout ? new URL(layout.shared, address) : new URL('.', address);
  const manager = new LoadingManager().setURLModifier(url => {
    signal.throwIfAborted();
    return archive.imageURL(url);
  });
  const loader = new QuarksLoader(manager);
  loader.setResourcePath(base.href);

  const external = new Map();
  const audio = new Map();
  const warnings = [];
  let geometries, textures, materials;
  function dispose() {
    for (const dependency of external.values()) dependency.dispose();
    for (const table of [geometries, materials, textures]) {
      for (const resource of Object.values(table ?? {})) resource.dispose();
    }
  }

  try {
    const images = await loader.parseImagesAsync(source.images ?? []);
    signal.throwIfAborted();
    const hdr = new Map(Object.entries(source.vfxHdrImages ?? {}).map(([uuid, descriptor]) =>
      [uuid, loadHdrImage(archive, base, descriptor)]));
    for (const [uuid, levels] of hdr) images[uuid] = new Source(levels[0]);

    const animations = loader.parseAnimations(source.animations);
    const meshRows = layout ? layout.meshes.map(({ uuid, path }) =>
      ({ ...archive.mesh(new URL(path, base)), uuid })) : source.geometries;
    geometries = parsePackedGeometries(loader, meshRows, loader.parseShapes(source.shapes));
    textures = loader.parseTextures(source.textures, images);
    for (const { uuid, image } of source.textures ?? []) {
      const levels = hdr.get(image);
      if (!levels) continue;
      const texture = textures[uuid];
      texture.type = HalfFloatType;
      if (levels.length > 1) texture.mipmaps = levels;
    }
    await Promise.all(Object.entries(source.vfxTextureMips ?? {}).map(([uuid, paths]) =>
      loadTextureMips(textures[uuid], paths, base, manager)));
    for (const [uuid, descriptor] of Object.entries(source.vfxCubemaps ?? {})) {
      const cubemap = await loadCubemap(archive, base, descriptor, manager);
      textures[uuid]?.dispose();
      textures[uuid] = cubemap;
    }
    signal.throwIfAborted();
    const materialRows = layout ? archive.json(new URL(layout.materials, address)) : source.materials;
    materials = loader.parseMaterials(materialRows, textures);

    const ancestry = new Set(ancestors).add(address.href);
    const references = standardReferences(source.object.userData?.lgpkgStandardVfx);
    const links = references.length ? archive.json(new URL('standard-resources.json', address), true) : undefined;
    for (const reference of references) {
      const key = standardAssetKey(reference);
      if (external.has(key) || audio.has(key)) continue;
      try {
        const dependency = links?.assets?.[key];
        if (!dependency) throw new Error(links?.warnings?.[key] ?? 'Missing packaged dependency.');
        const target = new URL(dependency, address);
        if (reference.kind === 'audio') {
          audio.set(key, loadAudio(archive, target));
        } else {
          if (ancestry.has(target.href)) throw new Error('Circular VFX dependency.');
          const child = await loadEffectResources(archive, target, signal, ancestry);
          external.set(key, child);
          warnings.push(...child.warnings);
        }
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(key + ' · ' + error.message);
      }
    }
    return {
      geometries, materials, textures, external, audio, warnings,
      create() {
        const effect = loader.parseObject(source.object, geometries, materials, textures, animations);
        loader.bindSkeletons(effect, loader.parseSkeletons(source.skeletons, effect));
        loader.bindLightTargets(effect);
        loader.linkReference(effect);
        return effect;
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
