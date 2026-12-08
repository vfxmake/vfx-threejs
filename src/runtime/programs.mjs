import {
  AlwaysStencilFunc, ClampToEdgeWrapping, Color, CubeTexture, DataTexture, DecrementStencilOp,
  DecrementWrapStencilOp, EqualStencilFunc, GreaterEqualStencilFunc, GreaterStencilFunc,
  IncrementStencilOp, IncrementWrapStencilOp, InvertStencilOp, KeepStencilOp, LessEqualStencilFunc,
  LessStencilFunc, LinearFilter, NeverStencilFunc, NoColorSpace, NotEqualStencilFunc,
  RepeatWrapping, ReplaceStencilOp, RGBAFormat, SRGBColorSpace, Vector2, Vector3, Vector4, ZeroStencilOp,
} from 'three';
import { createDrawMaterial } from './draw.mjs';
import { lighting, lightUniforms } from './lighting.mjs';
import { materialState } from './material.mjs';
import shaders from './programs.generated.mjs';

const prefix = 'Lordgame/VFX/';
const postPrefix = 'Lordgame/PostEffect/';
const transparentDefaults = { queue: 3000, cull: 0, write: 0 };
const opaqueDefaults = { queue: 2450, coverage: 1 };
const entries = {
  Uber: { state: transparentDefaults },
  UberCubemap: { state: transparentDefaults },
  UberMatcap: { state: transparentDefaults },
  UberParallax: { state: transparentDefaults },
  Toon: { state: opaqueDefaults, clip: true },
  ToonSimple: { state: opaqueDefaults, clip: true },
  ToonWiggle: { state: opaqueDefaults, clip: true },
  ScreenDistortion: {
    state: { queue: 3000, fixed: true, write: 0, src: 5, dst: 10, separateAlpha: true, srcAlpha: 1, dstAlpha: 10 },
    sceneColor: true, surfaceTransparent: true,
  },
  SurfaceOverlay: { state: transparentDefaults },
  PBR: { state: opaqueDefaults, clip: true, lit: true },
  PBRAnimated: { state: opaqueDefaults, clip: true, lit: true },
  PBRGemstone: { state: { ...opaqueDefaults, fixed: true }, clip: true, lit: true, surfaceTransparent: false },
  MeshDecal: {
    state: { ...transparentDefaults, src: 5, dst: 10, separateAlpha: true, srcAlpha: 1, dstAlpha: 10 },
    lit: true, surfaceTransparent: true,
  },
};

export const decalKeywords = [
  'BASE_REVEAL', 'BASE_NORMAL', 'BASE_REVEAL_NORMAL', 'PATTERN_AREA_MASK',
  'PATTERN_ASTRAL', 'PATTERN_POLAR', 'PATTERN_LIQUID', 'PATTERN_POISON',
  'PATTERN_SWIRL', 'PATTERN_EARTHQUAKE', 'PATTERN_PBR_CONJURATION',
].map(name => 'VFX_KW_DECAL_' + name);

const textureCoordinates = /* glsl */ `
uniform ivec4 vfxStream0;
uniform ivec4 vfxStream1;
uniform ivec4 vfxStream2;
uniform ivec2 vfxTiles;
uniform sampler2D vfxSpriteRegions;
uniform int vfxSpriteFrameCount;
uniform bool vfxHasStreams;
uniform bool vfxStretchUV;

vec2 vfxAtlasUV(vec2 uv, int tile) {
  if (vfxSpriteFrameCount > 0) {
    int idx = tile % vfxSpriteFrameCount;
    vec4 rect = texelFetch(vfxSpriteRegions, ivec2(idx, 0), 0);
    return uv * rect.zw + rect.xy;
  }
  int count = vfxTiles.x * vfxTiles.y;
  int idx = (tile % count + count) % count;
  ivec2 xy = ivec2(idx % vfxTiles.x, vfxTiles.y - 1 - idx / vfxTiles.x);
  return (uv + vec2(xy)) / vec2(vfxTiles);
}

vec4 vfxPack(ivec4 selector, vec4 lanes[6]) {
  vec4 values = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    int index = selector[i];
    if (index >= 0) values[i] = lanes[index / 4][index % 4];
  }
  return values;
}

void vfxPrepareTexcoords() {
  vec2 uv = vfxUV0.xy;
  if (vfxStretchUV) uv = vec2(1.0 - uv.y, uv.x);
  #ifdef VFX_PARTICLE_UV_FLIP
    // Flip in the Unity UV basis, before placing the coordinates in an atlas tile.
    uv = mix(uv, 1.0 - uv, lessThan(vfxFlipSigns().xy, vec2(0.0)));
  #endif
  float frame = vfxParticle.z;
  vec2 next = vfxAtlasUV(uv, int(floor(frame)) + 1);
  vfxUV0.xy = vfxAtlasUV(uv, int(floor(frame)));
  if (vfxHasStreams) {
    vec4 lanes[6] = vec4[6](vec4(vfxUV0.xy, vfxUV1.xy), vfxCustom1, vfxCustom2,
                            vec4(next, fract(frame), frame), vec4(vfxUV2.xy, vfxMeshUV3.xy), vec4(vfxParticle.x, 0.0, 0.0, 0.0));
    vfxUV0 = vfxPack(vfxStream0, lanes);
    vfxUV1 = vfxPack(vfxStream1, lanes);
    vfxUV2 = vfxPack(vfxStream2, lanes);
  }
}

`;

const vertex = textureCoordinates + /* glsl */ `
vec3 vfxVertex(vec3 p, inout vec3 n, inout vec3 t, mat4 m, mat4 inverseModel) {
  VertexDescriptionInputs values = BuildVertexDescriptionInputs(p, n, t,
    VfxTexcoords(vfxUV0, vfxUV1, vfxUV2), m, VfxTimeParameters(vfxTime));
  #ifdef VFX_UBER_WORLD_VERTEX_OFFSET
    // Unity's CPU mesh particle draw supplies scaled vertices and world-space normals.
    // Evaluate just the displacement to avoid subtracting large world positions.
    values.ObjectSpacePosition = vec3(0.0);
    values.ObjectSpaceNormal = normalize(transpose(mat3(inverseModel)) * n);
    VertexDescription displacement = VfxEvaluateVertex(values, mat4(1.0));
    return p + mat3(inverseModel) * displacement.Position;
  #else
    VertexDescription result = VfxEvaluateVertex(values, inverseModel);
    n = result.Normal;
    t = result.Tangent;
    return result.Position;
  #endif
}
`;

const fragment = /* glsl */ `
SurfaceDescriptionInputs vfxSurfaceInputs(vec2 uv) {
  float clipW = 1.0 / gl_FragCoord.w;
  vec4 sourceClip = vec4((uv * 2.0 - 1.0) * clipW, (1.0 - gl_FragCoord.z) * clipW, clipW);
  VfxScreenInputs screen = VfxBuildScreenInputs(uv, VFX_DRAW_SCREEN_FLIP, vfxViewport.zw, sourceClip, 1.0);
  bool sourceFrontFacing = gl_FrontFacing;
  #ifdef FLIP_SIDED
    // Three.js reverses front-face winding for BackSide. Unity's face sign keeps the original winding.
    sourceFrontFacing = !sourceFrontFacing;
  #endif
  VfxFragmentStreams streams = VfxFragmentStreams(vfxPositionWS, vfxNormalWS, vfxTangentWS,
    VfxTexcoords(vfxUV0, vfxUV1, vfxUV2), vfxColor, sourceFrontFacing);
  return BuildSurfaceDescriptionInputs(streams, vfxWorldToObject, VfxUnityWorldToView(viewMatrix),
    VfxUnityWorldViewDirection(vfxPositionWS, inverse(viewMatrix), isOrthographic),
    screen, VfxTimeParameters(vfxTime));
}

vec4 vfxFragment(vec2 uv) {
  SurfaceDescriptionInputs inputs = vfxSurfaceInputs(uv);
  SurfaceDescription surface = VfxEvaluateSurface(inputs, vfxWorldToObject, uv, vfxInverseProjection);
  float alpha = clamp(surface.Alpha, 0.0, 1.0);
  #ifdef VFX_ALPHA_CLIP
    #ifdef ALPHA_TO_COVERAGE
      float width = fwidth(alpha);
      float cutoff = surface.AlphaClipThreshold;
      alpha = cutoff <= 0.0 ? 1.0 :
        clamp((alpha - cutoff - 0.5 * width) / max(width, 0.0001) + 1.0, 0.0, 1.0);
      if (alpha < 0.0001) discard;
    #else
      if (alpha < surface.AlphaClipThreshold) discard;
    #endif
  #endif
  #ifdef VFX_LIGHTING
    vec3 color = vfxShadeSurface(surface, inputs);
  #else
    vec3 color = surface.BaseColor + surface.Emission;
  #endif
  #ifdef VFX_ALPHA_MODULATE
    color = mix(vec3(1.0), color, alpha);
  #endif
  #ifdef VFX_PREMULTIPLY
    color *= alpha;
  #endif
  #if !defined(VFX_TRANSPARENT) && !(defined(VFX_ALPHA_CLIP) && defined(ALPHA_TO_COVERAGE))
    alpha = 1.0;
  #endif
  return vec4(color, alpha);
}
`;

const shaderPrelude = /* glsl */ `
#define VFX_PIPELINE_URP 1
#define VFX_PASS_URP_FORWARD 1
#define VFX_DRAW_SCREEN_FLIP vec4(1.0, 1.0, 0.0, 0.0)
#define scene_depth vfxSceneDepth
#define scene_color vfxSceneColor
#define screen_color vfxSceneColor
#define gemstone_scene_color vfxSceneColor
`;

// Shared source declares surface functions in both compilation units. Their
// derivative expressions are only reached from the fragment entry.
const vertexPrelude = '#define dFdx(x) ((x) * 0.0)\n#define dFdy(x) ((x) * 0.0)\n#define fwidth(x) ((x) * 0.0)\n';

const streams = {
  UV: [0, 1], UV2: [2, 3], UV3: [16, 17], UV4: [18, 19],
  AnimBlend: [14], AnimFrame: [15], AgePercent: [20],
};

export function packVertexStreams(source, grid = false) {
  const components = [];
  const uv2IsNextFrame = grid && source?.includes('AnimBlend');
  for (const stream of source ?? []) {
    const custom = /^Custom([12])(X|XY|XYZ|XYZW)$/.exec(stream);
    if (custom) {
      const base = custom[1] === '1' ? 4 : 8;
      for (let i = 0; i < custom[2].length; i++) components.push(base + i);
    } else if (stream === 'UV2' && uv2IsNextFrame) {
      components.push(12, 13);
    } else if (Object.hasOwn(streams, stream)) {
      components.push(...streams[stream]);
    } else if (!['Position', 'Normal', 'Tangent', 'Color'].includes(stream)) {
      throw new Error('Unsupported VFX vertex stream: ' + stream);
    }
  }
  if (components.length > 12) throw new Error('VFX vertex streams exceed three TEXCOORD registers.');
  const padded = [...components, ...Array(12 - components.length).fill(-1)];
  return [padded.slice(0, 4), padded.slice(4, 8), padded.slice(8, 12)];
}

function geometryUniforms(geometryInfo, vertexStreams = geometryInfo.vertexStreams) {
  const selectors = packVertexStreams(vertexStreams, geometryInfo.tiles.some(count => count > 1) ||
    (geometryInfo.spriteSheet?.count ?? 0) > 1);
  return {
    vfxTiles: { value: geometryInfo.tiles },
    vfxSpriteRegions: { value: geometryInfo.spriteSheet?.regions ?? null },
    vfxSpriteFrameCount: { value: geometryInfo.spriteSheet?.count ?? 0 },
    vfxHasStreams: { value: vertexStreams?.length > 0 },
    vfxStretchUV: { value: geometryInfo.renderMode === 1 },
    vfxStream0: { value: selectors[0] },
    vfxStream1: { value: selectors[1] },
    vfxStream2: { value: selectors[2] },
  };
}

function usesParticleErosion(properties, customData, lane) {
  // The packed TEXCOORD0.w must read a Custom1 or Custom2 vector component.
  if (!(properties._UseParticleInputs > 0.5) || lane < 4 || lane > 11) return false;
  const stream = lane < 8 ? customData?.custom1 : customData?.custom2;
  const component = stream?.mode === 'vector' ? stream.components[lane % 4] : undefined;
  // The converter pads unused components with constant zero.
  return Boolean(component && !(component.mode === 'constant' && component.value.value === 0));
}

export function makeDefaultTextures() {
  const textures = Object.fromEntries(Object.entries({
    white: [255, 255, 255, 255], black: [0, 0, 0, 255], normal: [128, 128, 255, 255],
  }).map(([name, rgba]) => {
    const tex = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat);
    tex.needsUpdate = true;
    return [name, tex];
  }));
  const cube = new CubeTexture(Array(6).fill(textures.black));
  cube.minFilter = LinearFilter;
  cube.generateMipmaps = false;
  cube.needsUpdate = true;
  return { ...textures, cube };
}

function makeParameters(descriptor, binding, images, defaults, ownedTextures) {
  const textures = binding.textures ?? {};
  const properties = binding.properties;
  const params = {};
  for (const [name, [kind, initial, hint]] of Object.entries(descriptor.parameters)) {
    let value = properties[name] ?? initial;
    if (kind.startsWith('sampler')) {
      const source = name === 'gemstone_normal_repeat' ? '_Normal' :
        name === 'gemstone_height' ? '_ParallaxMap' : name;
      const ref = textures[source]?.texture;
      value = ref ? images[ref] : defaults[kind === 'samplerCube' ? 'cube' : initial];
      if (!value) throw new Error('Missing VFX texture ' + name + ': ' + ref);
      if (Boolean(value.isCubeTexture) !== (kind === 'samplerCube'))
        throw new Error('Unexpected VFX texture dimension: ' + name);
      const wrap = source !== name ? RepeatWrapping : hint === 'clamp' ? ClampToEdgeWrapping : null;
      const rawHeight = name === 'gemstone_height' && value.colorSpace !== NoColorSpace;
      if (rawHeight || (wrap !== null && (value.wrapS !== wrap || value.wrapT !== wrap))) {
        value = value.clone();
        if (wrap !== null) value.wrapS = value.wrapT = wrap;
        if (rawHeight) value.colorSpace = NoColorSpace;
        ownedTextures.push(value);
      }
    } else if (kind.startsWith('vec')) {
      if (hint === 'srgb') {
        const [r, g, b, a] = value;
        const color = new Color().setRGB(r, g, b, SRGBColorSpace);
        value = [color.r, color.g, color.b, a];
      }
      const row = textures[name.replace(/_ST$/, '')];
      if (row && name.endsWith('_ST')) value = [...row.scale, ...row.offset];
      const tex = textures[name.replace(/_TexelSize$/, '')];
      if (tex && name.endsWith('_TexelSize')) {
        const { width, height } = images[tex.texture].image;
        value = [1 / width, 1 / height, width, height];
      }
      const Vector = { vec2: Vector2, vec3: Vector3, vec4: Vector4 }[kind];
      value = new Vector().fromArray(value);
    }
    params[name] = { value };
  }
  if (params.normal_encoding || params.decal_normal_encoding) {
    const normal = textures._Normal ?? textures._NormalMap ?? textures._DistortionMap;
    const encoding = normal?.normalEncoding?.toLowerCase();
    if (encoding?.includes('rgb') || encoding?.includes('xyz'))
      (params.normal_encoding ?? params.decal_normal_encoding).value = 0;
  }
  return params;
}

function getDefines(binding, state, entry) {
  const keywords = new Set(binding.keywords);
  const props = binding.properties;
  const active = {};
  const materialSurface = keywords.has('_SURFACE_TYPE_TRANSPARENT') ||
    keywords.has('_BUILTIN_SURFACE_TYPE_TRANSPARENT') ||
    (props._Surface === undefined ? state.transparent : props._Surface !== 0);
  if (entry.surfaceTransparent ?? materialSurface) active.VFX_TRANSPARENT = 1;
  if (props._AlphaClip === undefined ? keywords.has('_ALPHATEST_ON') || entry.clip : props._AlphaClip !== 0)
    active.VFX_ALPHA_CLIP = 1;
  if (keywords.has('_ALPHAPREMULTIPLY_ON')) active.VFX_PREMULTIPLY = 1;
  if (keywords.has('_ALPHAMODULATE_ON')) active.VFX_ALPHA_MODULATE = 1;
  if (entry.lit) active.VFX_LIGHTING = 1;
  if (entry.lit && keywords.has('_SPECULAR_SETUP')) active.VFX_SPECULAR_WORKFLOW = 1;
  if (binding.shader === 'Lordgame/VFX/PBRGemstone' && props._Refraction > 0)
    active.VFX_GEMSTONE_REFRACTION = 1;
  if (binding.shader === 'Lordgame/VFX/MeshDecal') {
    if (props._UseAlphaClip > 0) active.VFX_ALPHA_CLIP = 1;
    const modes = decalKeywords.filter(keyword => keywords.has(keyword));
    if (modes.length > 1) throw new Error('Multiple effective MeshDecal modes.');
    if (modes.length) active[modes[0]] = 1;
  }
  for (const define of ['VFX_KW_ALPHA_OVERRIDE', 'VFX_KW_DYNAMIC_DENSITY', 'VFX_KW_SOFT_PARTICLES', 'VFX_KW_SECOND_NOISE_TINT']) {
    if (keywords.has(define)) active[define] = 1;
  }
  return active;
}

export function makeVfxMaterial(binding, textures, defaults, geometryInfo) {
  if (!binding || binding.version !== 1 || typeof binding.shader !== 'string')
    throw new Error('Missing or unsupported VFX material binding.');
  if (binding.shader.startsWith(postPrefix))
    return makePostEffectMaterial(binding, textures, defaults, geometryInfo);
  if (binding.shader.startsWith(prefix + 'Builtin/'))
    return makeBuiltinVfxMaterial(binding, textures, defaults, geometryInfo);
  const name = binding.shader.startsWith(prefix) ? binding.shader.slice(prefix.length) : '';
  if (!Object.hasOwn(entries, name) || !Object.hasOwn(shaders, name))
    throw new Error('Unsupported VFX program: ' + binding.shader);
  const entry = entries[name];
  const program = shaders[name];
  const { queue, material: state } = materialState(binding, entry.state);
  const defines = getDefines(binding, state, entry);
  const geometryParameters = geometryUniforms(geometryInfo);
  if (name === 'PBRAnimated' && usesParticleErosion(
    binding.properties, geometryInfo.customData, geometryParameters.vfxStream0.value[3],
  )) defines.VFX_PBR_PARTICLE_EROSION = 1;
  const ownedTextures = [];
  let parameters;
  try {
    parameters = makeParameters(program, binding, textures, defaults, ownedTextures);
  } catch (error) {
    ownedTextures.forEach(texture => texture.dispose());
    throw error;
  }
  if (name === 'Uber' && geometryInfo.renderMode === 2 &&
      parameters._DetailVertexOffsetChannel.value.lengthSq() > 0) {
    defines.VFX_UBER_WORLD_VERTEX_OFFSET = 1;
  }
  if (name === 'SurfaceOverlay' && geometryInfo.sourceBounds) {
    const { min, max } = geometryInfo.sourceBounds;
    parameters._LocalBoundsMinimum.value.set(min.x, min.y, -max.z, 0);
    parameters._LocalBoundsMaximum.value.set(max.x, max.y, -min.z, 0);
  }
  Object.assign(parameters, geometryParameters);
  const shared = shaderPrelude + program.glsl;
  const material = createDrawMaterial({
    vertex: vertexPrelude + shared + vertex, fragment: shared + (entry.lit ? lighting : '') + fragment,
    parameters: entry.lit ? { ...lightUniforms(), ...parameters } : parameters,
    defines, state, lights: Boolean(entry.lit),
  });
  material.addEventListener('dispose', () => ownedTextures.forEach(texture => texture.dispose()));
  material.name = name;
  const sceneColor = Boolean(entry.sceneColor || defines.VFX_GEMSTONE_REFRACTION);
  material.userData.vfxSceneColor = sceneColor;
  return { material, queue, depth: Boolean(defines.VFX_KW_SOFT_PARTICLES), sceneColor };
}

// Unity limits a Billboard's projected size after the post camera has scaled its parent.
const postBillboardVertex = /* glsl */ `
#ifdef VFX_POST_BILLBOARD_LIMITS
uniform vec2 vfxBillboardLimits;
mat4 vfxClampPostBillboard(mat4 model) {
  mat4 viewProjection = projectionMatrix * viewMatrix;
  vec4 center = viewProjection * model[3];
  vec4 right = viewProjection * (model[3] + model[0]);
  vec4 up = viewProjection * (model[3] + model[1]);
  if (min(center.w, min(right.w, up.w)) <= 0.00001) return model;
  vec2 extent = abs(right.xy / right.w - center.xy / center.w) +
                abs(up.xy / up.w - center.xy / center.w);
  float fraction = 0.5 * max(extent.x, extent.y);
  if (fraction > 0.00001) {
    float scale = clamp(fraction, vfxBillboardLimits.x, vfxBillboardLimits.y) / fraction;
    model[0] *= scale;
    model[1] *= scale;
  }
  return model;
}
#endif
vec3 vfxVertex(vec3 p, vec3 n, vec3 t, mat4 m, mat4 im) { return p; }
`;

function makePostEffectMaterial(binding, textures, defaults, geometryInfo) {
  const name = binding.shader.slice(postPrefix.length);
  const program = shaders['PostEffect/' + name];
  if (!program) throw new Error('Unsupported VFX program: ' + binding.shader);
  const frameKeyword = binding.keywords.includes('VFX_KW_POST_SCENE_COLOR');
  const sceneColor = program.sceneColor || frameKeyword;
  const fixed = ['ChromaticAberration', 'BlackWhiteFlash', 'CameraShake'].includes(name);
  const { queue, material: state } = materialState(binding, {
    ...transparentDefaults, fixed, cull: fixed || name === 'RadialBlur' ? 0 : 2,
    src: 5, dst: 10, separateAlpha: name !== 'RadialBlur', srcAlpha: 1, dstAlpha: 10,
  });
  const ownedTextures = [];
  let parameters;
  try {
    parameters = makeParameters(program, binding, textures, defaults, ownedTextures);
  } catch (error) {
    ownedTextures.forEach(texture => texture.dispose());
    throw error;
  }
  const defines = frameKeyword ? { VFX_KW_POST_SCENE_COLOR: 1 } : {};
  if (geometryInfo.billboardLimits?.[1] > 0) {
    defines.VFX_POST_BILLBOARD_LIMITS = 1;
    parameters.vfxBillboardLimits = { value: new Vector2().fromArray(geometryInfo.billboardLimits) };
  }
  const material = createDrawMaterial({
    vertex: textureCoordinates + postBillboardVertex,
    fragment: /* glsl */ `
      #ifndef PI
      #define PI 3.141592653589793
      #endif
      #ifndef TAU
      #define TAU 6.283185307179586
      #endif
      #define screen_color vfxSceneColor
      ${program.glsl}
      vec4 vfxFragment(vec2 screenUV) {
        VfxPostInputs values = VfxPostInputs(vfxUV0, vfxUV1, vfxColor, vfxUV1.z,
          vec2(screenUV.x, 1.0 - screenUV.y), vfxViewport.zw, vfxPositionWS,
          normalize(vfxNormalWS), vfxMirrorZ(cameraPosition), 1.0 / gl_FragCoord.w);
        return VfxPostEvaluate(values, vfxTime, 0.0);
      }
    `,
    parameters: { ...geometryUniforms(geometryInfo), ...parameters },
    state, defines,
  });
  material.addEventListener('dispose', () => ownedTextures.forEach(texture => texture.dispose()));
  material.name = name;
  material.userData.vfxSceneColor = sceneColor;
  return { material, queue, depth: false, sceneColor };
}

const builtinPasses = {
  MobileParticleAdditive:       { src: 5, dst: 1 },
  MobileParticleAlphaBlended:   { src: 5, dst: 10 },
  ParticleAdditive:             { src: 5, dst: 1,  rgb: true, soft: true, formula: 'TINT' },
  ParticleAdditiveSoft:         { src: 1, dst: 6,  rgb: true, soft: true, formula: 'PREMUL' },
  ParticleAlphaBlended:         { src: 5, dst: 10, rgb: true, soft: true, formula: 'TINT' },
  ParticleMultiply:             { src: 0, dst: 3,  soft: true, formula: 'MULTIPLY' },
  ParticleMultiplyDouble:       { src: 2, dst: 3,  rgb: true, soft: true, formula: 'MULTIPLY_DOUBLE' },
  ParticleAlphaPremultiply:      { src: 1, dst: 10, rgb: true, soft: true, formula: 'PARTICLE_PREMUL' },
  SpriteDefault:                { src: 1, dst: 10, formula: 'PREMUL', sprite: true },
  SpriteMask:                   { src: 1, dst: 0,  formula: 'MASK', sprite: true },
  UIDefault:                    { src: 5, dst: 10, formula: 'UI' },
};

const stencilComparisons = [AlwaysStencilFunc, NeverStencilFunc, LessStencilFunc, EqualStencilFunc,
  LessEqualStencilFunc, GreaterStencilFunc, NotEqualStencilFunc, GreaterEqualStencilFunc, AlwaysStencilFunc];
const stencilOperations = [KeepStencilOp, ZeroStencilOp, ReplaceStencilOp, IncrementStencilOp,
  DecrementStencilOp, InvertStencilOp, IncrementWrapStencilOp, DecrementWrapStencilOp];

function makeBuiltinVfxMaterial(binding, textures, defaults, geometryInfo) {
  const name = binding.shader.slice((prefix + 'Builtin/').length);
  const entry = builtinPasses[name];
  if (!entry) throw new Error('Unsupported built-in Shader: ' + binding.shader);
  const p = binding.properties;
  const keywords = binding.keywords;
  const texture = name => textures[binding.textures[name]?.texture] ?? defaults.white;
  const map = texture('_MainTex');
  map.updateMatrix();
  const mask = name === 'SpriteMask';
  const ui = name === 'UIDefault';
  const colorMask = mask ? 0 : ui ? p._ColorMask ?? 15 : entry.rgb ? 14 : 15;
  if (![0, 1, 14, 15].includes(colorMask)) throw new Error('Unsupported Builtin ColorMask: ' + colorMask);
  const { queue, material: state } = materialState({
    ...binding, properties: { _ZTest: ui ? p.unity_GUIZTestMode ?? 4 : 4 },
  }, {
    ...transparentDefaults, src: colorMask === 1 ? 0 : entry.src, dst: colorMask === 1 ? 1 : entry.dst,
    separateAlpha: true, srcAlpha: colorMask === 14 ? 0 : entry.src, dstAlpha: colorMask === 14 ? 1 : entry.dst,
  });
  state.colorWrite = colorMask !== 0;
  if (mask || p._StencilComp != null || p._StencilOp != null) {
    const comparison = stencilComparisons[p._StencilComp ?? 8];
    const operation = stencilOperations[p._StencilOp ?? (mask ? 2 : 0)];
    if (comparison === undefined || operation === undefined) throw new Error('Invalid Builtin stencil state.');
    Object.assign(state, {
      stencilWrite: mask || comparison !== AlwaysStencilFunc || operation !== KeepStencilOp,
      stencilFunc: comparison, stencilRef: p._Stencil ?? (mask ? 1 : 0), stencilZPass: operation,
      stencilFuncMask: p._StencilReadMask ?? 255, stencilWriteMask: p._StencilWriteMask ?? 255,
    });
  }
  const depth = entry.soft && keywords.includes('SOFTPARTICLES_ON');
  const defines = {};
  if (entry.formula) defines['VFX_BUILTIN_' + entry.formula] = 1;
  if (depth) defines.VFX_BUILTIN_SOFT = 1;
  if (entry.sprite) defines.VFX_BUILTIN_SPRITE = 1;
  if (entry.sprite && (keywords.includes('PIXELSNAP_ON') || p.PixelSnap === 1)) defines.VFX_BUILTIN_PIXEL_SNAP = 1;
  if (entry.sprite && keywords.includes('ETC1_EXTERNAL_ALPHA')) defines.VFX_BUILTIN_SPLIT_ALPHA = 1;
  if (ui && keywords.includes('UNITY_UI_CLIP_RECT')) defines.VFX_BUILTIN_CLIP_RECT = 1;
  if (ui && (keywords.includes('UNITY_UI_ALPHACLIP') || p._UseUIAlphaClip === 1)) defines.VFX_BUILTIN_ALPHA_CLIP = 1;
  const vector = (value, fallback = [1, 1, 1, 1]) => new Vector4().fromArray(value ?? fallback);
  const material = createDrawMaterial({
    vertex: textureCoordinates + /* glsl */ `
      uniform vec4 spriteFlip;
      vec3 vfxVertex(vec3 p, vec3 n, vec3 t, mat4 m, mat4 inverseModel) {
        return vec3(p.xy * spriteFlip.xy, p.z);
      }
    `,
    fragment: /* glsl */ `
      uniform sampler2D mainTex;
      uniform sampler2D alphaTex;
      uniform mat3 mainTexTransform;
      uniform float invFade;
      uniform float cutoff;
      uniform float externalAlpha;
      uniform vec4 materialTint;
      uniform vec4 rendererTint;
      uniform vec4 textureSampleAdd;
      uniform vec4 clipRect;
      uniform vec4 borderBlend;

      float clipEdge(float distance, float width) {
        return width > 0.0 ? smoothstep(0.0, width, distance) : step(0.0, distance);
      }

      vec4 vfxFragment(vec2 screenUV) {
        vec4 tint = vfxColor;
        #ifdef VFX_BUILTIN_SOFT
          float sceneEye = vfxSceneEyeDepth(screenUV, texture(vfxSceneDepth, screenUV).r, vfxInverseProjection);
          float partEye = vfxSceneEyeDepth(screenUV, gl_FragCoord.z, vfxInverseProjection);
          tint.a *= clamp(invFade * (sceneEye - partEye), 0.0, 1.0);
        #endif
        #ifdef VFX_BUILTIN_SPRITE
          vec2 uv = vfxUV0.xy;
        #else
          vec2 uv = (mainTexTransform * vec3(vfxUV0.xy, 1.0)).xy;
        #endif
        vec4 texel = texture(mainTex, uv);
        #ifdef VFX_BUILTIN_SPLIT_ALPHA
          texel.a = mix(texel.a, texture(alphaTex, uv).r, externalAlpha);
        #endif
        #ifdef VFX_BUILTIN_MASK
          if (texel.a < cutoff) discard;
          return materialTint;
        #endif
        vec4 color = (texel + textureSampleAdd) * tint * materialTint * rendererTint;
        #ifdef VFX_BUILTIN_TINT
          color *= 2.0;
          color.a = clamp(color.a, 0.0, 1.0);
        #elif defined(VFX_BUILTIN_PREMUL)
          color.rgb *= color.a;
        #elif defined(VFX_BUILTIN_PARTICLE_PREMUL)
          color *= tint.a;
        #elif defined(VFX_BUILTIN_MULTIPLY)
          color = mix(vec4(1.0), color, color.a);
        #elif defined(VFX_BUILTIN_MULTIPLY_DOUBLE)
          color = mix(vec4(.5), vec4(2.0 * color.rgb, color.a), color.a);
        #endif
        #ifdef VFX_BUILTIN_CLIP_RECT
          color.a *= clipEdge(vfxObjectXY.x - clipRect.x, borderBlend.x)
            * clipEdge(vfxObjectXY.y - clipRect.y, borderBlend.y)
            * clipEdge(clipRect.z - vfxObjectXY.x, borderBlend.z)
            * clipEdge(clipRect.w - vfxObjectXY.y, borderBlend.w);
        #endif
        #ifdef VFX_BUILTIN_ALPHA_CLIP
          if (color.a < .001) discard;
        #endif
        return color;
      }
    `,
    parameters: {
      ...geometryUniforms(geometryInfo, ['UV']),
      mainTex: { value: map }, alphaTex: { value: texture('_AlphaTex') }, mainTexTransform: { value: map.matrix },
      invFade: { value: p._InvFade ?? 1 }, cutoff: { value: p._Cutoff ?? 0 },
      externalAlpha: { value: p._EnableExternalAlpha ?? 0 },
      materialTint: { value: entry.formula === 'TINT' ? vector(p._TintColor, [.5, .5, .5, .5]) :
        vector(entry.sprite || ui ? p._Color : null) },
      rendererTint: { value: vector(name === 'SpriteDefault' ? p._RendererColor : null) },
      spriteFlip: { value: vector(name === 'SpriteDefault' ? p._Flip : null) },
      textureSampleAdd: { value: vector(ui ? p._TextureSampleAdd : null, [0, 0, 0, 0]) },
      clipRect: { value: vector(p._ClipRect, [-1e10, -1e10, 1e10, 1e10]) },
      borderBlend: { value: vector(p._BorderBlend, [0, 0, 0, 0]) },
    },
    state, defines,
  });
  material.name = binding.shader;
  return { material, queue, depth: Boolean(depth), sceneColor: false };
}

export function makeStockVfxSlice(source, tint, defaults, geometryInfo) {
  if (!source?.isMeshBasicMaterial) throw new Error('Unsupported built-in VFX material slot.');
  const map = geometryInfo.spriteTexture ?? source.map ?? defaults.white;
  map.updateMatrix();
  const parameters = {
    ...geometryUniforms(geometryInfo, ['UV']),
    stockMap: { value: map },
    stockTransform: { value: map.matrix },
    stockTint: { value: new Vector4().fromArray(tint ?? [1, 1, 1, 1]) },
  };
  const keys = ['transparent', 'depthWrite', 'depthTest', 'depthFunc', 'side', 'blending', 'blendEquation',
    'blendEquationAlpha', 'blendSrc', 'blendDst', 'blendSrcAlpha', 'blendDstAlpha', 'toneMapped'];
  const state = Object.fromEntries(keys.map(name => [name, source[name]]));
  const material = createDrawMaterial({
    vertex: textureCoordinates + 'vec3 vfxVertex(vec3 p, vec3 n, vec3 t, mat4 m, mat4 inverseModel) { return p; }',
    fragment: /* glsl */ `
      uniform sampler2D stockMap;
      uniform mat3 stockTransform;
      uniform vec4 stockTint;
      vec4 vfxFragment(vec2 pixel) {
        vec3 uv = stockTransform * vec3(vfxUV0.xy, 1.0);
        vec4 color = texture(stockMap, uv.xy) * vfxColor * stockTint;
        #ifdef VFX_STOCK_PREMULTIPLY
          color.rgb *= color.a;
        #endif
        return color;
      }
    `,
    parameters, state: { ...state, forceSinglePass: true },
    defines: source.premultipliedAlpha ? { VFX_STOCK_PREMULTIPLY: 1 } : {},
  });
  material.name = source.name || 'Built-in particle material';
  return { material, queue: source.transparent ? 3000 : 2000, depth: false, sceneColor: false };
}
