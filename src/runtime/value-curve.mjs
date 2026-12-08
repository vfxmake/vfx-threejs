import { ValueGeneratorFromJSON } from 'quarks.core';

export function valueCurve(metadata) {
  if (metadata.mode !== 'twoCurves') return ValueGeneratorFromJSON(metadata.value);
  const min = ValueGeneratorFromJSON(metadata.minimum);
  const max = ValueGeneratorFromJSON(metadata.maximum);
  const slot = new WeakMap();
  return {
    startGen(memory) {
      min.startGen(memory);
      max.startGen(memory);
      slot.set(memory, memory.length);
      memory.push(Math.random());
    },
    genValue(memory, time) {
      const low = min.genValue(memory, time);
      return low + (max.genValue(memory, time) - low) * memory[slot.get(memory)];
    },
  };
}
