## 曲库与慢网播放

- 调整谱面、音频与首拍 Marker 的下载顺序，自动试听在冷启动时为首拍资源让出带宽。手动试听仍会立即请求原试听音频。
- 默认 Marker 支持 Brotli 压缩的无损色表图集，保留完整的 32 帧首拍动画及原有的格式回退。
- 在 Edge 冷缓存、1 Mbps 下行、90 ms 延迟下复测 Evans、VOLAQUAS 和灼熱Beach Side Bunny 的 EXT 谱面。按相同的点歌方式，这三首的点歌到可播放中位数比上一轮本地构建从 5.37 秒降到 4.13 秒。

## 关于菜单

- 新增「音乐魔方游玩导出」，直接打开 jubility-curve-tool 的最新 GitHub Release。

本次 GitHub Release 提供源码 ZIP 和 tar.gz。
