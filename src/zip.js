import { strFromU8, unzipSync } from 'fflate';
import { decodeVfxBinary } from './runtime/binary-data.mjs';

const root = new URL('https://vfx-package.invalid/archive/');
const defaultEntry = 'effect.quarks.json';

function memberPath(address) {
  const url = new URL(address, root);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) || url.search || url.hash)
    throw new Error(`VFX resource is outside the ZIP: ${address}`);
  return decodeURIComponent(url.pathname.slice(root.pathname.length));
}

function unpack(bytes) {
  const names = new Set();
  return new Map(Object.entries(unzipSync(bytes, {
    filter({ name }) {
      if (name.endsWith('/')) return false;
      if (name.includes('\\') || name.includes('\0') || name === '__proto__' ||
          name.split('/').some(part => !part || part === '.' || part === '..') || names.has(name))
        throw new Error(`Invalid or duplicate VFX ZIP member: ${name}`);
      names.add(name);
      return true;
    },
  })));
}

function entryURL(files, readJson) {
  let folder = root;
  if (!files.has(defaultEntry) && !files.has('manifest.json')) {
    const folders = new Set([...files.keys()].filter(name => name.includes('/')).map(name => name.split('/')[0]));
    if (folders.size === 1) folder = new URL(encodeURIComponent([...folders][0]) + '/', root);
  }
  const manifest = readJson(new URL('manifest.json', folder), true);
  if (manifest !== undefined && (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)))
    throw new Error('Invalid VFX ZIP manifest.');
  const entry = manifest?.entry ?? defaultEntry;
  if (typeof entry !== 'string' || !entry.endsWith('.json'))
    throw new Error('The VFX ZIP manifest must name a JSON entry.');
  const address = new URL(entry, folder);
  if (!files.has(memberPath(address))) throw new Error(`VFX ZIP entry is missing: ${entry}`);
  return address;
}

export async function openZip(input, signal) {
  let buffer;
  if (input instanceof Blob) {
    buffer = await input.arrayBuffer();
  } else {
    const response = await fetch(input, { signal });
    if (!response.ok) throw new Error(`VFX ZIP request failed (${response.status}): ${input}`);
    buffer = await response.arrayBuffer();
  }
  signal.throwIfAborted();
  const files = unpack(new Uint8Array(buffer));
  const imageURLs = new Map();
  const readMeshes = new WeakSet();

  function read(address, optional = false) {
    const path = memberPath(address);
    const content = files.get(path);
    if (!content && !optional) throw new Error(`VFX ZIP resource is missing: ${path}`);
    return content;
  }
  function json(address, optional = false) {
    const content = read(address, optional);
    return content && JSON.parse(strFromU8(content).replace(/^\uFEFF/, ''));
  }
  return {
    entry: entryURL(files, json),
    json,
    mesh(address) {
      if (!address.pathname.endsWith('.vfxb')) return json(address);
      const content = read(address);
      // Distinct geometry UUIDs can refer to the same ZIP member. Keep their mutable buffers independent.
      const mesh = decodeVfxBinary(readMeshes.has(content) ? content.slice() : content);
      readMeshes.add(content);
      return mesh;
    },
    bytes(address) {
      return read(address).slice().buffer;
    },
    imageURL(address) {
      if (/^data:image\//i.test(address)) return address;
      const path = memberPath(address);
      if (!imageURLs.has(path))
        imageURLs.set(path, URL.createObjectURL(new Blob([read(address)])));
      return imageURLs.get(path);
    },
    dispose() {
      for (const url of imageURLs.values()) URL.revokeObjectURL(url);
      imageURLs.clear();
      files.clear();
    },
  };
}
