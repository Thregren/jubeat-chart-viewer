## 数字谱节奏重建

- 有原始街机节拍事件的谱面由 HAKU 脉冲、MEASURE 小节线和击打时刻重建节奏。记录的 BPM 缺失或错误时仍可生成。
- 对局部节奏以留出的击打事件验证候选拍长，并保留实际分拍位置。数字谱编号、击打与长押时刻继续与播放器对应。
- 在统一曲库抽查的 180 张街机谱面上，删除 TEMPO 并置错图表 BPM 后，生成结果一致。全部通过播放器事件对齐检查。

本次 GitHub Release 提供源码 ZIP 和 tar.gz。[与 v0.7.32 对比](https://github.com/Thregren/jubeat-chart-viewer/compare/v0.7.32...v0.7.33)
