import {
  DepthTexture, HalfFloatType, Mesh, MeshBasicMaterial, OrthographicCamera,
  NoToneMapping, PlaneGeometry, UnsignedByteType, Vector4, WebGLRenderTarget,
} from 'three';

function linearColorType(renderer) {
  return renderer.extensions.has('EXT_color_buffer_float') ? HalfFloatType : UnsignedByteType;
}

export class VfxSceneCapture {
  constructor() {
    this.targets = {};
    this.viewport = new Vector4();
  }

  render(renderer, scene, camera, runtimes, shaderTime) {
    // The direct host pass preserves per-material toneMapped flags.
    if (renderer.getRenderTarget() || renderer.xr.isPresenting || renderer.toneMapping !== NoToneMapping ||
        !runtimes.some(runtime => runtime.hasShaderDraws())) {
      this.prepare(renderer, scene, camera, runtimes, shaderTime);
      renderer.render(scene, camera);
      return;
    }
    renderer.getCurrentViewport(this.viewport);
    const width = Math.round(this.viewport.z);
    const height = Math.round(this.viewport.w);
    if (width <= 0 || height <= 0) return;
    if (!this.output) {
      const target = new WebGLRenderTarget(width, height, {
        type: linearColorType(renderer),
        stencilBuffer: true,
        samples: renderer.getContextAttributes().antialias ? Math.min(4, renderer.capabilities.maxSamples) : 0,
      });
      const quad = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({
        map: target.texture, depthTest: false, depthWrite: false, toneMapped: false,
      }));
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 2);
      camera.position.z = 1;
      this.output = { target, quad, camera };
    }
    const { target, quad, camera: outputCamera } = this.output;
    target.setSize(width, height);
    const autoClear = renderer.autoClear;
    try {
      // Blend before display conversion and preserve highlights above 1.0.
      renderer.setRenderTarget(target);
      renderer.autoClear = true;
      this.prepare(renderer, scene, camera, runtimes, shaderTime);
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = autoClear;
    }
    renderer.render(quad, outputCamera);
  }

  prepare(renderer, scene, camera, runtimes, shaderTime) {
    for (const runtime of runtimes) runtime.prepare(camera, renderer, scene, shaderTime);
    if (runtimes.some(runtime => runtime.needsSceneCapture())) {
      const background = this.capture(renderer, scene, camera);
      for (const runtime of runtimes) runtime.setSceneInputs(background);
      if (runtimes.some(runtime => runtime.hasOpaqueColorConsumer()) &&
          runtimes.some(runtime => runtime.hasTransparentSceneConsumer())) {
        const opaque = this.capture(renderer, scene, camera, 'opaque');
        for (const runtime of runtimes) runtime.setSceneInputs(background, opaque);
      }
    }
  }

  capture(renderer, scene, camera, phase = 'background') {
    renderer.getCurrentViewport(this.viewport);
    const width = Math.max(1, Math.round(this.viewport.z));
    const height = Math.max(1, Math.round(this.viewport.w));
    const target = this.targets[phase] ??= new WebGLRenderTarget(width, height, {
      type: linearColorType(renderer),
      depthTexture: new DepthTexture(width, height),
    });
    target.setSize(width, height);
    const previous = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const mip = renderer.getActiveMipmapLevel();
    const autoClear = renderer.autoClear;
    const hidden = new Set();
    scene.traverseVisible(object => {
      const value = object.material;
      if (!value) return;
      for (const material of Array.isArray(value) ? value : [value]) {
        if (material?.visible &&
            (material.transparent || material.transmission > 0 ||
             (phase === 'background' && material.userData.vfxSceneColor))) {
          material.visible = false;
          hidden.add(material);
        }
      }
    });
    try {
      renderer.setRenderTarget(target);
      renderer.autoClear = true;
      renderer.render(scene, camera);
    } finally {
      for (const material of hidden) material.visible = true;
      renderer.setRenderTarget(previous, face, mip);
      renderer.autoClear = autoClear;
    }
    return { color: target.texture, depth: target.depthTexture };
  }

  dispose() {
    for (const target of Object.values(this.targets)) target.dispose();
    this.targets = {};
    if (this.output) {
      this.output.target.dispose();
      this.output.quad.geometry.dispose();
      this.output.quad.material.dispose();
      this.output = null;
    }
  }
}
