const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
// VFXB v1 uses the same tag order in the Python packer.
const typed = [
  [Float32Array, 'getFloat32'], [Uint32Array, 'getUint32'], [Uint16Array, 'getUint16'],
  [Uint8Array, 'getUint8'], [Int32Array, 'getInt32'], [Int16Array, 'getInt16'],
  [Int8Array, 'getInt8'], [Float64Array, 'getFloat64'], [Uint8ClampedArray, 'getUint8'],
];

export function decodeVfxBinary(bytes) {
  if (bytes.length < 5 || bytes[0] !== 86 || bytes[1] !== 70 || bytes[2] !== 88 || bytes[3] !== 66 || bytes[4] !== 1)
    throw new Error('Unsupported VFX binary format.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let offset = 5;

  function take(size) {
    const start = offset;
    offset += size;
    if (offset > bytes.length) throw new Error('Truncated VFX binary data.');
    return start;
  }

  function align(size) {
    take((size - offset % size) % size);
  }

  function uint() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[take(1)];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && value <= 0xffffffff) return value;
    }
    throw new Error('Invalid VFX binary integer.');
  }

  const stringCount = uint();
  if (stringCount > bytes.length - offset) throw new Error('Invalid VFX binary string count.');
  const strings = new Array(stringCount);
  for (let i = 0; i < stringCount; i++) {
    const size = uint();
    const start = take(size);
    strings[i] = decoder.decode(bytes.subarray(start, start + size));
  }
  align(8);

  function string() {
    const index = uint();
    if (index >= strings.length) throw new Error('Invalid VFX binary string index.');
    return strings[index];
  }

  function values(depth) {
    if (depth > 128) throw new Error('VFX binary data is too deeply nested.');
    const tag = bytes[take(1)];
    switch (tag) {
      case 0: return null;
      case 1: return false;
      case 2: return true;
      case 3: {
        const code = uint();
        return (code >>> 1) ^ -(code & 1);
      }
      case 4: return view.getFloat64(take(8), true);
      case 5: return string();
      case 6: {
        const count = uint();
        if (count > bytes.length - offset) throw new Error('Invalid VFX binary array length.');
        const result = new Array(count);
        for (let i = 0; i < count; i++) result[i] = values(depth + 1);
        return result;
      }
      case 7: {
        const count = uint();
        if (count > (bytes.length - offset) / 2) throw new Error('Invalid VFX binary field count.');
        const result = {};
        for (let i = 0; i < count; i++) {
          const key = string();
          const value = values(depth + 1);
          if (key === '__proto__')
            Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
          else result[key] = value;
        }
        return result;
      }
      default: {
        const entry = typed[tag - 8];
        if (!entry) throw new Error('Unknown VFX binary value.');
        const [Type, get] = entry;
        const count = uint();
        const size = Type.BYTES_PER_ELEMENT;
        align(size);
        const start = take(count * size);
        if (littleEndian && (bytes.byteOffset + start) % size === 0)
          return new Type(bytes.buffer, bytes.byteOffset + start, count);
        const result = new Type(count);
        for (let i = 0; i < count; i++) result[i] = view[get](start + i * size, true);
        return result;
      }
    }
  }

  const document = values(0);
  if (offset !== bytes.length) throw new Error('Unexpected VFX binary data.');
  return document;
}
