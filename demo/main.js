import { VfxPlayer } from 'vfx-threejs';
import { renderer, scene, camera, onFrame } from './scene.js';

const player = new VfxPlayer({ renderer, scene, camera });
onFrame(deltaSeconds => player.frame(deltaSeconds));

const playButton = document.querySelector('#play');
const status = document.querySelector('#status');
let effect;

async function play() {
  playButton.disabled = true;
  status.textContent = '正在加载';
  try {
    effect?.stop();
    effect = await player.play('/effects/demo.zip');
    status.textContent = effect.warnings.join('\n');
  } catch (error) {
    status.textContent = error.message;
  } finally {
    playButton.disabled = false;
  }
}

playButton.onclick = play;
document.querySelector('#pause').onclick = () => effect?.pause();
document.querySelector('#resume').onclick = () => effect?.resume();
document.querySelector('#stop').onclick = () => effect?.stop();
window.addEventListener('pagehide', event => { if (!event.persisted) player.dispose(); });
await play();
