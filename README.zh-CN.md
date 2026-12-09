# vfx-threejs

[English](README.md) · **简体中文**

在 Three.js 的 WebGL 场景中播放转换后的粒子特效 ZIP。`VfxPlayer` 在浏览器里解包和加载资源，通过 Quarks 推进粒子模拟，再与场景中的其他对象一起绘制。

[npm 包](https://www.npmjs.com/package/vfx-threejs) · [示例代码](demo/main.js) · [示例 ZIP](demo/public/effects/demo.zip)

## 快速接入

在现有的 Three.js 项目中安装。

```sh
npm install vfx-threejs
```

播放器通过 peer dependency 与宿主共用 `three@0.187.0`。请使用该版本创建的 `WebGLRenderer`、`Scene` 和 `Camera`。

将[示例 ZIP](demo/public/effects/demo.zip) 放到项目的静态资源目录，使浏览器能通过 `/effects/demo.zip` 访问它，然后把现有的 Three.js 对象交给播放器。

```js
import { VfxPlayer } from 'vfx-threejs';

const player = new VfxPlayer({ renderer, scene, camera });
const effect = await player.play('/effects/demo.zip');

let previousMs;
renderer.setAnimationLoop(nowMs => {
  player.frame((nowMs - (previousMs ?? nowMs)) / 1000);
  previousMs = nowMs;
});
```

项目已有渲染循环时，把 `player.frame(deltaSeconds)` 接到其中作为场景绘制步骤。它会推进所有正在播放的特效并绘制场景。再次调用 `player.play()` 可以添加另一个实例。

## 播放 API

| API | 用途 |
| --- | --- |
| `new VfxPlayer({ renderer, scene, camera })` | 将播放器接入现有 Three.js 场景。 |
| `await player.play(zip)` | 从 URL、浏览器 `File` 或 `Blob` 加载并播放，返回特效实例。 |
| `player.frame(deltaSeconds)` | 推进特效并绘制场景。每帧传入经过的秒数。 |
| `effect.pause()` / `effect.resume()` | 暂停单个实例的模拟，或从暂停处继续。 |
| `effect.stop()` | 从场景移除一个实例并释放其资源。 |
| `effect.object` | 特效的 Three.js 对象组，可以设置位置、旋转和缩放。 |
| `effect.state` / `effect.warnings` | 读取播放状态或包内依赖的诊断信息。 |
| `player.dispose()` | 取消加载、停止所有实例并释放播放器资源。场景和渲染器由宿主管理。 |

## 特效 ZIP 格式

每个 ZIP 包含 Quarks 特效及其引用的资源。特效和材质使用 JSON，网格支持二进制 VFXB 和旧版 JSON。根目录的 `manifest.json` 可以指定入口，例如 `{"entry":"effect/effect.quarks.json"}`。默认入口为 ZIP 根目录或单个外层目录下的 `effect.quarks.json`。

请保留转换产物里贴图、材质和网格的相对路径，包括 `lgpkgResources` 声明的共享资源路径。特效入口旁的 `standard-resources.json` 用于将关联特效和音频映射到同一个 ZIP 的文件。[粒子喷泉示例](demo/public/effects/demo.zip) 包含入口清单和共享资源。

浏览器会请求 ZIP，并通过 Blob URL 加载贴图。跨域获取 ZIP 时，在托管 ZIP 的服务端启用 CORS。网站启用内容安全策略时，请在 `img-src` 指令中允许 `blob:`。

## 本地运行 Demo

在仓库根目录使用 Node.js 22.12 或更高版本执行。

```sh
npm ci
npm run dev -- --open
```

页面会自动播放粒子喷泉，可用按钮播放、暂停、继续和停止。完整示例位于源码仓库的 [demo 目录](demo/)。

## 开发与测试

- `src/zip.js` 解包并解析特效资源的路径。
- `src/player.js` 负责实例生命周期、播放控制和每帧更新。
- `src/runtime/` 将 Quarks 0.18.0 接入 Three.js，处理包括场景颜色或深度采样在内的材质和 Shader。

```sh
npm test
```

测试会把 `npm pack` 产物装到干净项目，在无头 WebGL 中检查 ZIP 播放、暂停、继续、停止和重播。可以设置 `CHROME_PATH` 指定 Chrome 或 Chromium 的可执行文件。

## 许可证

从 `0.1.1` 起，vfx-threejs 按 [PolyForm Shield 1.0.0](LICENSE) 公开提供源码。许可证允许按其条款使用、修改和再分发，并限制使用本软件提供竞争产品或服务。

已发布到 npm 的 [`0.1.0`](https://www.npmjs.com/package/vfx-threejs/v/0.1.0) 仍采用 MIT 许可证。
