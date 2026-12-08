import { GLSL3, ShaderMaterial, Vector4 } from 'three';

// Unity object/world coordinates reflect Z relative to Three.js. Both
// view spaces use -Z forward. WebGL samples depth in [0, 1] with near=0.
export const drawSpace = /* glsl */ `
vec3 vfxMirrorZ(vec3 v) { return v * vec3(1.0, 1.0, -1.0); }

mat4 vfxSourceModel(mat4 m) {
  return mat4(vec4(vfxMirrorZ(m[0].xyz), 0.0),
              vec4(vfxMirrorZ(m[1].xyz), 0.0),
              vec4(-vfxMirrorZ(m[2].xyz), 0.0),
              vec4(vfxMirrorZ(m[3].xyz), 1.0));
}

float vfxSceneEyeDepth(vec2 uv, float depth, mat4 inverseProjection) {
  vec4 p = inverseProjection * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return -p.z / p.w;
}
`;

const uniforms = /* glsl */ `
uniform float vfxTime;
uniform vec4 vfxViewport;
uniform sampler2D vfxSceneColor;
uniform sampler2D vfxSceneDepth;
uniform mat4 vfxInverseProjection;
`;

const varyings = /* glsl */ `
varying vec3 vfxPositionWS;
varying vec3 vfxNormalWS;
varying vec4 vfxTangentWS;
varying vec4 vfxUV0;
varying vec4 vfxUV1;
varying vec4 vfxUV2;
varying vec4 vfxColor;
varying vec2 vfxObjectXY;
flat varying mat4 vfxWorldToObject;
`;

const attributes = /* glsl */ `
attribute vec4 vfxMeshUV0;
attribute vec4 vfxMeshUV1;
attribute vec4 vfxMeshUV2;
attribute vec4 vfxMeshUV3;
attribute vec4 vfxMeshTangent;
attribute vec4 vfxParticleColor;
attribute vec4 vfxCustom1;
attribute vec4 vfxCustom2;
attribute vec4 vfxParticle;
#if defined(VFX_PARTICLE_UV_FLIP) || defined(VFX_PARTICLE_MESH_FLIP)
vec3 vfxFlipSigns() {
  ivec3 bits = ivec3(int(vfxParticle.w)) & ivec3(1, 2, 4);
  return mix(vec3(1.0), vec3(-1.0), notEqual(bits, ivec3(0)));
}
#endif
`;

const vertexMain = /* glsl */ `
void main() {
  mat4 drawModel = modelMatrix;
  #ifdef USE_INSTANCING
    drawModel *= instanceMatrix;
  #endif
  #ifdef VFX_POST_BILLBOARD_LIMITS
    drawModel = vfxClampPostBillboard(drawModel);
  #endif
  mat4 sourceModel = vfxSourceModel(drawModel);
  vfxWorldToObject = inverse(sourceModel);
  vfxColor = vfxParticleColor;
  vfxUV0 = vfxMeshUV0;
  vfxUV1 = vfxMeshUV1;
  vfxUV2 = vfxMeshUV2;
  vfxPrepareTexcoords();
  vec3 srcPos = vfxMirrorZ(position);
  vec3 srcNormal = vfxMirrorZ(normal);
  vec3 srcTangent = vfxMirrorZ(vfxMeshTangent.xyz);
  float tangentSign = -vfxMeshTangent.w;
  #ifdef VFX_PARTICLE_MESH_FLIP
    // Unity reflects mesh attributes in local space and keeps the triangle indices.
    vec3 flip = vfxFlipSigns();
    srcPos *= flip;
    srcNormal *= flip;
    srcTangent *= flip;
  #elif defined(VFX_PARTICLE_UV_FLIP)
    vec2 flip = vfxFlipSigns().xy;
    if (vfxStretchUV) srcTangent = vec3(0.0, -1.0, 0.0);
    srcTangent *= flip.x;
    tangentSign = -flip.x * flip.y;
  #endif
  srcPos = vfxVertex(srcPos, srcNormal, srcTangent, sourceModel, vfxWorldToObject);
  vfxObjectXY = srcPos.xy;
  vfxPositionWS = (sourceModel * vec4(srcPos, 1.0)).xyz;
  vfxNormalWS = normalize(transpose(mat3(vfxWorldToObject)) * srcNormal);
  vfxTangentWS = vec4(normalize(mat3(sourceModel) * srcTangent), tangentSign);
  gl_Position = projectionMatrix * viewMatrix * vec4(vfxMirrorZ(vfxPositionWS), 1.0);
  #ifdef VFX_BUILTIN_PIXEL_SNAP
    vec2 pixels = vfxViewport.zw * .5;
    gl_Position.xy = roundEven(gl_Position.xy / gl_Position.w * pixels) / pixels * gl_Position.w;
  #endif
}
`;

const fragmentMain = /* glsl */ `
out vec4 vfxFragColor;
#define gl_FragColor vfxFragColor
void main() {
  vec2 screenUV = (gl_FragCoord.xy - vfxViewport.xy) / vfxViewport.zw;
  gl_FragColor = vfxFragment(screenUV);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createDrawMaterial({ vertex, fragment, parameters = {}, defines = {}, state = {}, lights = false }) {
  return new ShaderMaterial({
    ...state,
    glslVersion: GLSL3,
    lights,
    defines: { ...defines },
    uniforms: {
      vfxTime: { value: 0 },
      vfxViewport: { value: new Vector4(0, 0, 1, 1) },
      vfxSceneColor: { value: null },
      vfxSceneDepth: { value: null },
      vfxInverseProjection: { value: null },
      ...parameters,
    },
    defaultAttributeValues: {
      vfxMeshUV0: [0, 0, 0, 0], vfxMeshUV1: [0, 0, 0, 0], vfxMeshUV2: [0, 0, 0, 0],
      vfxMeshUV3: [0, 0, 0, 0],
      vfxMeshTangent: [1, 0, 0, -1], vfxParticleColor: [1, 1, 1, 1],
      vfxCustom1: [0, 0, 0, 0], vfxCustom2: [0, 0, 0, 0], vfxParticle: [0, 0, 0, 0],
    },
    vertexShader: [drawSpace, uniforms, attributes, varyings, vertex, vertexMain].join('\n'),
    fragmentShader: [drawSpace, uniforms, varyings, fragment, fragmentMain].join('\n'),
  });
}
