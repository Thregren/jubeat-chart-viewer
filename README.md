# jubeat 谱面查看器

在 4×4 面板上随音乐查看 jubeat 谱面，用逐帧 Marker、数字谱和节奏轴核对按键顺序、同押与长押。支持放慢播放、片段循环和按小节定位，适合读谱与练习。

**[打开在线查看器](https://ub.thregren.world/)** · **[最新 Release](https://github.com/Thregren/jubeat-chart-viewer/releases/latest)** · **[离线使用](#离线使用)** · **[本地运行](#本地运行与开发)**

当前源码版本 **v0.7.35**。本次发布包含曲库界面细化、甜品站 Marker 曲线修正与文档更新，详情见[发布说明](docs/release-v0.7.35.md)。

## 开始看谱

1. 在曲库中搜索曲名或艺术家，选择歌曲，再选择 **BSC / ADV / EXT** 难度。手机上通过「打开曲库」进入选曲。
2. 点击播放。Marker 跟随谱面出现，音符序号与同押高亮帮助辨认按键顺序。
3. 拖动物量条定位片段，或打开「数字谱」「节奏轴」查看具体拍点；难读的片段可以放慢并设置 A–B 循环。
4. 点击「分享」，生成当前歌曲与难度的链接。

浏览器支持时，可以将网页添加到主屏幕或安装为应用。安装网页不等于下载完整离线曲库；完整离线使用见下文。

| 桌面播放界面 | 手机曲库与筛选 |
| --- | --- |
| ![桌面曲库、4×4 面板和播放控制](docs/viewer-desktop.png) | ![手机曲库的等级、难度和长押筛选](docs/viewer-mobile.png) |

## 选曲、筛选与排序

- **版本选择**：点击「全部版本」浏览收录版本，每个版本显示歌曲数；进入后用「返回曲库」退出。
- **等级筛选**：支持 1～10 级，10 级还可细分至 **10.1～10.9**。选择「10 级」会包含所有 10.x。
- **组合筛选**：等级、BSC / ADV / EXT 难度、长押 / 非长押三个条件在同一行设置。多条件必须由同一张谱面同时满足，避免不同难度分别匹配而误入结果。
- **清除条件**：点击已选条件旁的 × 单独移除，或点击同一行的「清除筛选」重置。
- **排序**：可按曲名、版本、等级、Note 数排列。在排序菜单中点击方向按钮切换升序与降序，外部按钮用 **↑ / ↓** 显示当前方向。等级与 Note 数使用符合当前筛选条件的谱面最高值，缺失值排在末尾。
- **7 日热门**：进入热门列表后只保留「返回全部」导航，减少无关控件。

桌面曲库侧栏默认展开，点击左上角箭头可收起；左侧靠上的窄竖向「展开」按钮可恢复侧栏。搜索框旁的「图选 Marker」用于浏览动画缩略图。

## 读谱与播放

| 功能 | 用途 |
| --- | --- |
| 逐帧 Marker | 切换不同动画外观；可让 Marker 在歌曲变速时保持原速。甜品站的接近过程按实机视频近似校准为前快后慢，判定时刻保持不变。 |
| 数字谱（MEMO） | 按小节查看键位和节奏，播放时跟随当前小节并点亮键位；暂停后保留亮框。支持小节定位、前后切换及 TXT 导出。 |
| 节奏轴与物量条 | 查看音符分布、长押与密集段落，并跳转到对应位置。 |
| 变速与循环 | 支持 0.25×～2× 保音调变速、A–B 片段循环和整首循环，可调整音画偏移。 |
| 音符辅助 | 首 Marker 提示、音符序号、同押高亮和长押结束倒计时可按需要调整。 |
| 音效与试听 | 可选择按键音效、设置同押独立音效。启用自动试听后，选曲会播放并循环试听片段，点击播放则进入完整谱面。 |
| 外观与曲目资料 | 可切换主题、查看谱面能力图；有资料的歌曲可查看背景故事与来源。 |

设置会保存在当前浏览器或客户端中。歌曲、背景资料和可用功能会随所加载的曲库及部署方式有所不同。

## 离线使用

**源码版本与客户端安装包分别发布。** v0.7.35 提供源码 ZIP / tar.gz，不附带新的客户端安装包或曲库。现有完整跨平台轻量客户端为 **v0.7.1**，不包含之后新增的界面与功能；需要最新功能可使用网页版或自行构建。

- [v0.7.1 客户端下载与 SHA256 校验文件](https://github.com/Thregren/jubeat-chart-viewer/releases/tag/v0.7.1)：Windows x64 / ARM64、macOS Intel / Apple 芯片、Linux x86_64 / ARM64，以及 Android APK。
- [曲库与客户端下载页（夸克网盘）](https://pan.quark.cn/s/e9c12157e039)：曲库包使用 `jubeat-library-*.zip`，实际版本与内容以下载页为准。

桌面端解压客户端并启动，将完整曲库 ZIP 拖入窗口，或从文件菜单导入。Android 安装 APK 后，点击「导入资源包」选择同一份曲库 ZIP。导入校验完成后即可离线看谱和听歌，更新时需为旧库、新库和暂存文件预留空间。

GitHub 自动提供的 **Source code** 是程序源码，不能作为客户端安装包或曲库导入。`web-*.partNNN.zip` 是网站部署分卷，也不是客户端曲库包。

[客户端安装与曲库导入说明](docs/压缩曲库与客户端.md) · [网站部署说明](deploy/README.md)

## 本地运行与开发

前端使用原生 JavaScript 与 Canvas，无需前端打包即可运行。Python 负责曲库处理和本地服务，Electron 与 Android 外壳提供离线客户端。真实歌曲曲库不随源码仓库提供。

### 用合成曲库试跑

在仓库根目录执行以下命令。需要 Python 3；依赖文件使用固定版本及哈希。合成曲库用于界面与流程测试，不含真实歌曲。

```bash
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install --require-hashes -r tools/requirements.txt
python3 tools/browser_fixture.py --out /tmp/jubeat-viewer-demo
python3 tools/serve.py /tmp/jubeat-viewer-demo/site --port 8124
```

打开 <http://127.0.0.1:8124/>。以上是 macOS / Linux shell 写法；Windows 可在 PowerShell 中用 `.venv\Scripts\Activate.ps1` 激活环境，并将输出目录换成本地临时目录。

### 使用自己的曲库

曲库须符合 [jubeat-directory-v1 目录格式](docs/目录曲库.md)，不是任意音频文件夹。

```bash
python3 tools/build_directory.py --library /path/to/library --out site
python3 tools/serve.py site --port 8124
```

构建结果包含索引、网页资源、Marker 图集与歌曲分享页。部署需要正确支持音频 Range 请求，并保留内容哈希资源的引用关系；完整步骤见 [部署文档](deploy/README.md)。

### 检查与代码入口

```bash
sh tools/check.sh --full                 # 本地逻辑、构建与可用的浏览器回归
sh tools/check.sh --release              # 发布检查，额外要求 PHP CLI
python3 tools/set_version.py --check     # 检查各处版本是否一致
```

CI 使用 Python 3.13、Node.js 22，运行发布检查、Chromium 浏览器回归与 Android 纯 Java 测试。本地浏览器检查还需要安装 `tools/browser` 中的依赖与 Playwright 浏览器；涉及音频转换的检查需要 FFmpeg。以检查输出中的通过、跳过和失败项为准。

| 路径 | 内容 |
| --- | --- |
| `jubeat_viewer/player/static/` | 播放器、曲库、筛选、数字谱、主题和录制前端 |
| `jubeat_viewer/player/` | Python 开发服务器、曲库读取与资源服务 |
| `marker/` | Marker 帧素材、清单与来源说明 |
| `tools/` | 曲库构建、测试、录制与发布工具 |
| `electron/`、`android/` | 桌面与 Android 客户端 |
| `deploy/` | 网站部署与可选统计服务 |

[开发服务器](jubeat_viewer/README.md) · [开发、快捷键与录制参考](docs/开发与部署参考.md) · [可选访客统计](deploy/visitors/README.md)

## 更新记录

- **[v0.7.35](docs/release-v0.7.35.md)**：筛选与导航布局细化，外部显示排序方向，窄侧栏展开按钮，甜品站动画曲线修正，README 重写。
- **[v0.7.34](docs/release-v0.7.34.md)**：等级与 10.x 细分筛选、双向排序、桌面侧栏收起，数字谱按需加载及构建、启动性能优化。
- [全部 Releases](https://github.com/Thregren/jubeat-chart-viewer/releases)：查看各版本变更与实际附件。

## 许可与素材

程序代码采用 [MIT 许可证](LICENSE)。游戏名称、音乐、封面、Marker 等第三方素材不属于 MIT 授权范围，权利归各权利人，来源及使用说明见 [THIRD-PARTY.md](THIRD-PARTY.md)。本项目为非官方谱面查看工具，与 KONAMI 无关联。
