import {
  AddEquation, AlwaysDepth, BackSide, CustomBlending, DoubleSide, DstAlphaFactor,
  DstColorFactor, EqualDepth, FrontSide, GreaterDepth, GreaterEqualDepth, LessDepth,
  LessEqualDepth, NeverDepth, NoBlending, NotEqualDepth, OneFactor, OneMinusDstAlphaFactor,
  OneMinusDstColorFactor, OneMinusSrcAlphaFactor, OneMinusSrcColorFactor,
  SrcAlphaFactor, SrcAlphaSaturateFactor, SrcColorFactor, ZeroFactor,
} from 'three';

const factors = [
  ZeroFactor, OneFactor, DstColorFactor, SrcColorFactor, OneMinusDstColorFactor, SrcAlphaFactor,
  OneMinusSrcColorFactor, DstAlphaFactor, OneMinusDstAlphaFactor, SrcAlphaSaturateFactor,
  OneMinusSrcAlphaFactor,
];
const comparisons = [
  AlwaysDepth, NeverDepth, LessDepth, EqualDepth, LessEqualDepth, GreaterDepth,
  NotEqualDepth, GreaterEqualDepth, AlwaysDepth,
];
const culling = [DoubleSide, BackSide, FrontSide];

function lookup(table, value, property) {
  const result = table[value];
  if (!Number.isInteger(value) || result === undefined)
    throw new Error(`Unsupported VFX material ${property}: ${value}`);
  return result;
}

export function materialState(binding, defaults) {
  const p = binding.properties;
  const read = (name, fallback) => defaults.fixed ? fallback : p[name] ?? fallback;
  const src = read('_SrcBlend', defaults.src ?? 1);
  const dst = read('_DstBlend', defaults.dst ?? 0);
  const srcAlpha = defaults.separateAlpha ? read('_SrcBlendAlpha', defaults.srcAlpha ?? src) : src;
  const dstAlpha = defaults.separateAlpha ? read('_DstBlendAlpha', defaults.dstAlpha ?? dst) : dst;
  const depth = read('_ZTest', 4);
  const opaqueBlend = src === 1 && dst === 0 && srcAlpha === 1 && dstAlpha === 0;
  const queue = binding.renderQueue >= 0 && binding.renderQueue != null
    ? binding.renderQueue : defaults.queue;
  return {
    queue,
    material: {
      side: lookup(culling, read('_Cull', defaults.cull ?? 2), 'Cull'),
      transparent: queue > 2500,
      depthTest: depth !== 0,
      depthFunc: lookup(comparisons, depth, 'ZTest'),
      depthWrite: read('_ZWrite', defaults.write ?? 1) !== 0,
      blending: opaqueBlend ? NoBlending : CustomBlending,
      blendEquation: AddEquation,
      blendEquationAlpha: AddEquation,
      blendSrc: lookup(factors, src, 'SrcBlend'),
      blendDst: lookup(factors, dst, 'DstBlend'),
      blendSrcAlpha: lookup(factors, srcAlpha, 'SrcBlendAlpha'),
      blendDstAlpha: lookup(factors, dstAlpha, 'DstBlendAlpha'),
      alphaToCoverage: read('_AlphaToMask', defaults.coverage ?? 0) !== 0,
      forceSinglePass: true,
      toneMapped: false,
    },
  };
}
