import { BufferAttribute, BufferGeometryLoader } from 'three';

function canWrap(mesh) {
  const data = mesh.data;
  return mesh.type === 'BufferGeometry' && !mesh.isInstancedBufferGeometry &&
    data?.index?.type === 'Uint32Array' && data.index.array instanceof Uint32Array &&
    data.attributes && Object.values(data.attributes).every(attribute =>
      attribute.type === 'Float32Array' && attribute.array instanceof Float32Array &&
      !attribute.isInterleavedBufferAttribute && !attribute.isInstancedBufferAttribute);
}

export function parsePackedGeometries(loader, meshes, shapes) {
  if (!meshes?.some(canWrap)) return loader.parseGeometries(meshes, shapes);

  const metadataLoader = new BufferGeometryLoader();
  return Object.fromEntries(meshes.map(mesh => {
    if (!canWrap(mesh)) return [mesh.uuid, loader.parseGeometries([mesh], shapes)[mesh.uuid]];
    const { index, attributes, ...metadata } = mesh.data;
    // Keep Three's groups and bounds handling, while attaching the packed buffers without a copy.
    const geometry = metadataLoader.parse({ ...mesh, data: { ...metadata, attributes: {} } });
    geometry.setIndex(new BufferAttribute(index.array, 1));
    for (const [name, attribute] of Object.entries(attributes)) {
      const buffer = new BufferAttribute(attribute.array, attribute.itemSize, attribute.normalized);
      if (attribute.name !== undefined) buffer.name = attribute.name;
      if (attribute.usage !== undefined) buffer.setUsage(attribute.usage);
      if (attribute.gpuType !== undefined) buffer.gpuType = attribute.gpuType;
      geometry.setAttribute(name, buffer);
    }
    geometry.uuid = mesh.uuid;
    if (mesh.name !== undefined) geometry.name = mesh.name;
    if (mesh.userData !== undefined) geometry.userData = mesh.userData;
    return [mesh.uuid, geometry];
  }));
}
