import { EquirectangularReflectionMapping, UniformsLib, UniformsUtils } from 'three';

export function lightUniforms() {
  return {
    ...UniformsUtils.clone(UniformsLib.lights),
    vfxEnvironmentCube: { value: null },
    vfxEnvironmentEquirect: { value: null },
    vfxEnvironmentMode: { value: 0 },
    vfxEnvironmentIntensity: { value: 1 },
    vfxEnvironmentMip: { value: 0 },
  };
}

export function bindEnvironment(uniforms, scene) {
  const image = scene?.environment;
  const cube = image?.isCubeTexture;
  const equirect = image?.mapping === EquirectangularReflectionMapping;
  uniforms.vfxEnvironmentMode.value = cube ? 1 : equirect ? 2 : 0;
  uniforms.vfxEnvironmentCube.value = cube ? image : null;
  uniforms.vfxEnvironmentEquirect.value = equirect ? image : null;
  uniforms.vfxEnvironmentIntensity.value = scene?.environmentIntensity ?? 1;
  const width = cube ? image.image[0]?.width ?? image.image[0]?.image?.width : image?.image?.width;
  uniforms.vfxEnvironmentMip.value = image?.generateMipmaps && width ? Math.floor(Math.log2(width)) : 0;
}

export const lighting = /* glsl */
`
#include <common>
#include <bsdfs>
#include <lights_pars_begin>
uniform samplerCube vfxEnvironmentCube;
uniform sampler2D vfxEnvironmentEquirect;
uniform int vfxEnvironmentMode;
uniform float vfxEnvironmentIntensity;
uniform float vfxEnvironmentMip;

vec3 vfxEnvironment(vec3 direction, float roughness) {
  float lod = roughness * vfxEnvironmentMip;
  if (vfxEnvironmentMode == 1) {
    return textureLod(vfxEnvironmentCube, vec3(-direction.x, direction.yz), lod).rgb * vfxEnvironmentIntensity;
  }
  if (vfxEnvironmentMode == 2) {
    vec2 uv = vec2(atan(direction.z, direction.x) / (2.0 * PI) + 0.5,
                   asin(clamp(direction.y, -1.0, 1.0)) / PI + 0.5);
    return textureLod(vfxEnvironmentEquirect, uv, lod).rgb * vfxEnvironmentIntensity;
  }
  return vec3(0.0);
}

vec3 vfxDirect(vec3 n, vec3 v, IncidentLight light, vec3 diffuseColor, vec3 f0, float roughness) {
  float nl = max(dot(n, light.direction), 0.0);
  if (!light.visible || nl <= 0.0) return vec3(0.0);
  vec3 h = normalize(light.direction + v);
  float nv = max(dot(n, v), 0.0001);
  float nh = max(dot(n, h), 0.0);
  float vh = max(dot(v, h), 0.0);
  float a = roughness * roughness;
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float distribution = a2 / max(PI * d * d, 0.000001);
  float gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  float gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  float visibility = 0.5 / max(gv + gl, 0.00001);
  vec3 f = F_Schlick(f0, 1.0, vh);
  return nl * light.color * (BRDF_Lambert(diffuseColor) + f * distribution * visibility);
}

vec3 vfxShadeSurface(SurfaceDescription surface, SurfaceDescriptionInputs values) {
  vec3 ns = values.WorldSpaceNormal;
  if (dot(surface.NormalTS, surface.NormalTS) > 0.00001) {
    ns = mat3(values.WorldSpaceTangent, values.WorldSpaceBiTangent, ns) * surface.NormalTS;
  }
  vec3 worldNormal = normalize(vfxMirrorZ(ns)) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 n = normalize(mat3(viewMatrix) * worldNormal);
  vec3 viewPosition = (viewMatrix * vec4(vfxMirrorZ(values.WorldSpacePosition), 1.0)).xyz;
  vec3 v = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-viewPosition);
  float roughness = clamp(1.0 - surface.Smoothness, 0.045, 1.0);
  float metallic = clamp(surface.Metallic, 0.0, 1.0);
  vec3 f0 = mix(vec3(0.04), surface.BaseColor, metallic);
  vec3 diffuseColor = surface.BaseColor * (1.0 - metallic);
  #ifdef VFX_SPECULAR_WORKFLOW
    f0 = surface.Specular;
    diffuseColor = surface.BaseColor * (1.0 - max(max(f0.r, f0.g), f0.b));
  #endif
  vec3 color = vec3(0.0);
  IncidentLight light;
  #if NUM_DIR_LIGHTS > 0
    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      getDirectionalLightInfo(directionalLights[i], light);
      color += vfxDirect(n, v, light, diffuseColor, f0, roughness);
    }
  #endif
  #if NUM_POINT_LIGHTS > 0
    for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
      getPointLightInfo(pointLights[i], viewPosition, light);
      color += vfxDirect(n, v, light, diffuseColor, f0, roughness);
    }
  #endif
  #if NUM_SPOT_LIGHTS > 0
    for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
      getSpotLightInfo(spotLights[i], viewPosition, light);
      color += vfxDirect(n, v, light, diffuseColor, f0, roughness);
    }
  #endif
  vec3 irradiance = ambientLightColor;
  #if defined(USE_LIGHT_PROBES)
    irradiance += getLightProbeIrradiance(lightProbe, n);
  #endif
  #if NUM_HEMI_LIGHTS > 0
    for (int i = 0; i < NUM_HEMI_LIGHTS; i++)
      irradiance += getHemisphereLightIrradiance(hemisphereLights[i], n);
  #endif
  vec3 reflection = reflect(-vfxMirrorZ(values.WorldSpaceViewDirection), worldNormal);
  vec3 indirect = (irradiance + vfxEnvironment(worldNormal, 1.0)) * BRDF_Lambert(diffuseColor);
  indirect += vfxEnvironment(reflection, roughness) * f0;
  return color + indirect * clamp(surface.Occlusion, 0.0, 1.0) + surface.Emission;
}
`;
