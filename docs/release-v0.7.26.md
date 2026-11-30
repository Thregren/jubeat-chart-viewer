## Marker 渲染优化

- 紧凑 Marker 图集一次解码，播放时直接按帧取图。非当前皮肤的已解码素材缓存限制为 4 MiB。
- 序号贴图按字形裁切，相近尺寸的面板共享同押描边缓存。密集同押减少重复裁切和 Canvas 状态切换，长押按区间跳过已结束的音符。
- 本机 Edge 的模拟移动视口测试中，默认样式的渲染像素缓冲从 12.85 MiB 降到 5.79 MiB，密集谱面预热后的 Marker 绘制 P95 从 3.0–3.1 ms 降到 2.6 ms。
- 普通播放允许轻微采样差异。录制模式抽查的 84 帧逐像素一致。

此版本含 v0.7.25 的数字谱更新。Release 提供 GitHub 生成的源码 ZIP 和 tar.gz。[打开在线查看器](https://ub.thregren.world/) · [与 v0.7.25 对比](https://github.com/Thregren/jubeat-chart-viewer/compare/v0.7.25...v0.7.26)
