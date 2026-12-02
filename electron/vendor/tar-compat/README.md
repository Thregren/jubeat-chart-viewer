# tar 8 构建兼容层

使用上游 `tar@8.0.5` 处理所有归档内容。此模块只适配本仓库构建依赖的调用方式，不实现归档解析，也不恢复旧版本的路径校验逻辑。

- electron-builder 的 `create({file, ...}, files)` 和 `extract({file, ...})` 直接交给上游。
- node-gyp 的 `pipeline(response, checksum, tar.extract(options))` 转换为 Node Writable，并将字节传入 tar 8 的显式 `input`。
- Writable 完成前等待解压结束，传播读写错误及取消，保持背压。

要求 Node.js 22+。兼容性测试位于 `tools/test_tar_compat.mjs`；上游构建工具全面支持 tar 8 后可移除此层。不宣称兼容 tar 7 的全部 API。
