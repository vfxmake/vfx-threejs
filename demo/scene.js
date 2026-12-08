import { Color, PerspectiveCamera, Scene, WebGLRenderer } from 'three';

export const scene = new Scene();
scene.background = new Color(0x0b1323);
export const camera = new PerspectiveCamera(37, 3 / 2, 0.01, 50);
camera.position.set(0, 1.3, 5);
camera.lookAt(0, 0.8, 0);
export const renderer = new WebGLRenderer({ antialias: true, stencil: true });
renderer.setSize(720, 480, false);
document.querySelector('#viewport').append(renderer.domElement);

export function onFrame(render) {
  let previous;
  renderer.setAnimationLoop(now => {
    render((now - (previous ?? now)) / 1000);
    previous = now;
  });
}
