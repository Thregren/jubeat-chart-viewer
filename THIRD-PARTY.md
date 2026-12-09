# 第三方素材与依赖

本仓库的 **MIT 许可（[LICENSE](LICENSE)）只覆盖代码** —— 即 `jubeat_viewer/`（Python 服务端 + 前端
HTML/CSS/JS）、`tools/`、`deploy/`、`electron/` 里的脚本、配置与应用图标。

下面这些内容**不在 MIT 授权范围内**，版权归各自权利人所有；它们只是出于「个人核对谱面」的目的
随仓库一并配布，**不代表授权**。

## 1. jubeat 素材（KONAMI）

| 路径 | 内容 | 出处 / 说明 |
|---|---|---|
| `jubeat_viewer/player/static/theme-art-v1-*.webp` | 各版本界面主题装饰 | 从相应游戏版本的背景或标题纹理缩放导出；来源清单见 `docs/theme-assets.json`。 |
| `jubeat_viewer/player/static/version-logo-jubeat-unit.png` | jubeat U'nit 标识 | [KONAMI 官方网站原图](https://eacache.s.konaminet.jp/game/jubeat/unit/teaser/img/top/logo.png) |
| `marker/jubeat_official/` | **官方** marker 逐帧 PNG（58 套设计 × MA/H1–H4/FR 三通道，5524 张 160×160） | 主要从街机 jubeat（beyond the ave.，l44）的 `contents/data/d3/model/*.bin` 里逐帧解出；小埋/NEW GAME!/永谷园联动恢复自 Qubell，Otoca d’or 来自 plus，Stealth 历史画风来自各代 HDD，甜品站来自华立中国版并缩至160px；完整来源与转换见 `additional-markers-provenance.json`，推出时间来源见 `release-sources.json`；小埋的角色版权及逐帧校验见 `marker/jubeat_official/tm0041-provenance.json`；街机渲染时序从 `jubeat.dll` 反汇编读出，中国版甜品站采用单独的查看器适配时序，见 `marker/jubeat_official/README.md` |
| `marker/jubeat_marker_frames/` | marker 逐帧 PNG、判定爆花特效、preview、filmstrip | 社区公开配布（yuisin、Amy、jujube / Stepland、jubeat analyser 等），逐条出处记在 `marker/jubeat_marker_frames/README.md` 与各素材的 `meta.json` |
| `marker/jubeat_marker_banners/` | 各版本 banner | 官方素材整理 |
| `marker/jubeat_official_markers.png` / `.csv` / `.md` | 官方 marker 一览（缩略图 + 清单） | 从游戏内 OPTION → マーカー选择画面整理（RemyWiki / jubeat@Wiki / BEMANIWiki 三方对照） |
| `docs/screenshot.jpg` | 界面截图 | 截图中的曲目、封面版权归各原作者 |

`jubeat`、`jubeat plus`、`jubeat saucer` 等名称，以及曲目、封面、marker 图案，其著作权与商标权
归 **KONAMI Digital Entertainment** 及各原作者所有。

- 这些素材仅限**个人核对谱面 / 制作谱面视频**使用，**请勿商用、请勿再分发**。
- **本项目与 KONAMI 无任何关联**，未获授权或认可（not affiliated with KONAMI）。
- 权利人若提出异议，会立即删除对应素材。

## 2. 曲库与音效

- **曲库**取自 [Swan416ya/Jubeat2Malody-GUI](https://github.com/Swan416ya/Jubeat2Malody-GUI/tree/mcz-releases)
  整理打包的 jubeat `.mcz`（Malody 谱面格式）；本项目只做浏览与回放，**曲库本身不入库**。
  注意：`.mcz` 只是这些素材的原始打包格式，现在的构建与运行都不再解析它
  （只读 `jubeat-directory-v1` 目录曲库，见 `docs/目录曲库.md`）。
  （见 `.gitignore` 的 `music/`）。
- `se/` 下的音效（太鼓「咚 / 咔」、比利·海灵顿等）同为第三方素材，**不入库**，只保留
  `se/README.txt` 说明格式。
- `jubeat_viewer/player/static/jojo-*.wav` 使用社区上传的 [拳击](https://www.myinstants.com/en/instant/jojo-punch-92476/)、
  [オラ](https://www.myinstants.com/en/instant/star-platinum-single-ora-14465/) 和
  [無駄](https://www.myinstants.com/en/instant/dio-muda-muda-8321/) 采样。同押由拳击采样处理而成。
  原动画集数和再分发授权尚未核实。
- `jubeat_viewer/player/static/cabinet-tap.wav` 来自《Conflict》音乐魔方机台录像 C048 的节拍音，使用同曲音频辅助消除背景音乐。
  `cabinet-chord.wav` 使用该采样的起音和模拟面板共振制作。
- 构建产物（`site/`、`dist-php/`、`electron/dist/`）不入库。
- 公网部署请自行加 Basic Auth 或 IP 白名单，见 [deploy/README.md](deploy/README.md)。

## 3. 代码中嵌入 / 依赖的第三方部分

| 位置 | 内容 | 许可 |
|---|---|---|
| `jubeat_viewer/player/static/index.html`（`.brand-gh`） | GitHub octicon 图标 | MIT © GitHub, Inc. |
| `electron/` | Electron、electron-builder | MIT |
| `jubeat_viewer/player/thumbs.py` | Pillow（可选，缺省时回落 macOS `sips`） | HPND |
| `jubeat_viewer/player/static/video-media.js` | Mediabunny 1.66.5，将浏览器编码的帧和音轨封装为 MP4 / WebM。可从 [npm 发布包](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz) 获取对应的 TypeScript 源码和许可全文。 | MPL-2.0 © Vanilagy |
| `video-aac.js`、`video-aac-worker.js` | Mediabunny AAC Encoder 1.66.5。[对应源码、构建方法与许可全文](https://registry.npmjs.org/@mediabunny/aac-encoder/-/aac-encoder-1.66.5.tgz)。主线程入口使用同源 Worker 路径，跳过负时间戳的 AAC 预填充帧，并成批发送 PCM。Worker 按原有帧边界调用编码器，内含未修改的 [FFmpeg AAC 源码版本](https://github.com/FFmpeg/FFmpeg/tree/60a2818f76dcd1fee3155b1791304af104a0fc1b)。 | MPL-2.0 © Vanilagy and contributors。FFmpeg LGPL-2.1-or-later |
| Electron 打包产物 | 随包附带 Electron 及其依赖的许可文件 | 见包内 `LICENSES.chromium.html` |

Python 侧除 Pillow 外只用标准库。
