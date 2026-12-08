import { Vector4 } from 'three';
import { ColorGeneratorFromJSON } from 'quarks.core';
import { valueCurve } from './value-curve.mjs';

function compile(stream) {
  if (!stream) return null;
  if (stream.mode === 'vector') return { fields: stream.components.map(valueCurve) };
  if (stream.mode === 'color') return { color: ColorGeneratorFromJSON(stream.value) };
  throw new Error('Unsupported VFX custom stream encoding: ' + stream.mode);
}

export function attachCustomData(system, data) {
  if (!data) return null;
  if (data.schemaVersion !== 'unity_particle_quarks_exporter.custom_data.v1')
    throw new Error('Unsupported VFX custom data version.');
  const streams = [compile(data.custom1), compile(data.custom2)];
  const memory = new WeakMap();
  const current = [new Vector4(), new Vector4()];
  const behavior = {
    type: 'LgpkgCustomData',
    initialize(particle) {
      const states = streams.map(stream => {
        const state = [];
        stream?.color?.startGen(state);
        stream?.fields?.forEach(field => field.startGen(state));
        return state;
      });
      memory.set(particle, states);
    },
    update() {},
    frameUpdate() {},
    reset() {},
  };
  system.behaviors.push(behavior);
  return {
    read(particle, age) {
      const states = memory.get(particle);
      for (const [i, stream] of streams.entries()) {
        const value = current[i].set(0, 0, 0, 0);
        if (stream?.color && states) stream.color.genColor(states[i], value, age);
        if (stream?.fields && states) {
          stream.fields.forEach((field, component) =>
            value.setComponent(component, field.genValue(states[i], age)));
        }
      }
      return current;
    },
    dispose() {
      const index = system.behaviors.indexOf(behavior);
      if (index >= 0) system.behaviors.splice(index, 1);
    },
  };
}
