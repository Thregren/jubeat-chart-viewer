# 部署到境外服务器（宝塔 nginx，纯静态）

运行时**不需要任何后端**：全程只有 nginx 发静态文件，CPU/内存开销接近 0，抗并发能力等同于普通静态站。

## 1. 本机构建

```bash
# 用本地统一曲库目录（含 data/library.json）生成 site/
python3 tools/build_directory.py --library <曲库目录> --out site
```

默认构建入口是 `tools/build_directory.py`，只接受 `--library` / `--out` / `--no-markers`：
按索引把目录下的 WAV、封面、谱面原样铺到站点，不导入 MCZ、不转码、不需要 ffmpeg。
源文件用**硬链接**落到 `site/`（跨卷时退化成拷贝），所以重复构建基本是秒级，
删歌之后旧的内容哈希资源会留在原地，保证已经打开的页面不会 404。

想要小一点的包，先用 `tools/compress_directory.py` 从母库生成一份 Opus 精简目录库
（参数与流程见 [../docs/目录曲库.md](../docs/目录曲库.md)），再把精简库当 `--library` 构建：

```bash
python3 tools/compress_directory.py --source <母库> --out <精简库> --report <报告目录>
python3 tools/build_directory.py --library <精简库> --out site
```

- 转码只在 `compress_directory.py` 那一步发生，按内容哈希缓存在 `cache/audio-opus/`，
  母库没动就不会重转；换码率用 `JUBEAT_OPUS_BITRATE=96k`（改了参数会整库重转）
- 本机没有 `ffmpeg` 时那一整步会直接报错退出，不会静默出一份没转码的包
- 构建使用同目录暂存与互斥锁，失败不发布；生产服务器仍需先验证新资源，最后切换入口

### iOS 15 音频兼容

Safari/iOS 15 播放 WebM/Opus 的实现不稳定，且直到 iOS 18.4 才支持 Ogg/Opus；
iOS 11 起则支持 Opus-in-CAF。构建完成后在目标目录生成 CBR CAF 兼容音源：

```bash
python3 deploy/build-audio-caf.py --root site/songs --jobs 4
```

旧版 Safari 会自动把 `.ogg` 请求切到同目录的 `.caf`，并使用原生音频流式播放；
其他浏览器继续使用原有的 `.ogg`。生成器输出 Opus CBR 80k，逐文件用
`ffprobe` 校验并原子替换，
已生成且源文件未更新的文件会自动跳过。更新曲库后需要再运行一次。

## 2. 上传

```bash
rsync -av site/ root@your-server:/www/.jubeat-release-new/
```

先上传到独立发布目录，核对完整性，再切换站点根目录或发布入口。保留旧发布用于回滚；不要对正在服务的站点直接使用 `rsync --delete`。

（或者先打包再传：`tar -C site -czf site.tar.gz .`，2.0 GB 压缩后约 1.9 GB——音频已经是 Ogg，压不动。）

### 只在服务器上换音源编码（不用重传 1.5 GB）

音频换了编码格式时，本地重建只要几秒，但把新的 1.5 GB 走 API 分块上传要十几万次调用、
几小时都下不来。源站上本来就有整套旧音源，就地重编码更快：

```bash
scp deploy/reencode-audio-opus.sh root@your-server:/www/.jubeat-encode/
ssh root@your-server
cd /www/.jubeat-encode && bash reencode-audio-opus.sh
```

- 参数与 `tools/audio_opus.py` 完全一致，逐首校验 codec 与时长；**转失败就原样复制源文件**，
  宁可包大一点也不会让某首歌没声音。已经转好的文件会跳过，中断了重跑即可
- 2 核机器上 1371 首约 **28 分钟**（`nice -n 19`，不抢站点 CPU），产物落在
  `/www/.jubeat-audio-new`，跑完自己核对一遍再换目录
- 换目录（原子，线上不会看到半成品）：

```bash
cd /www/wwwroot/your-site/media
mv audio audio-old && mv /www/.jubeat-audio-new audio
chown -R www:www audio
find audio -type d -exec chmod 755 {} +
find audio -type f -exec chmod 644 {} +
```

确认站点能放音（见下面「验证」）之后再删 `audio-old`。

## 3. 配置 nginx

1. 宝塔面板 → 网站 → 添加站点（纯静态、不建数据库、不建 FTP）
2. 把站点根目录指到 `site/`
3. 打开「配置文件」，把 [nginx-site.conf.example](nginx-site.conf.example) 里的
   `location` 段与 `gzip` 段贴进去（面板自带的 `listen 443`、证书、日志路径保留）
4. 面板里开启 HTTPS + HTTP/2（HTTP/2 对首屏那一堆小图收益明显）

构建会为带内容哈希的版本索引、前端文件和首拍色表一起生成 Brotli 文件。
在 `http` 中加载 [Brotli 协商映射](brotli/map.conf)，并在站点的通用哈希资源
`location` 前加载 [Brotli 资源规则](brotli/locations.conf)。资源 URL
保持原样。不支持 Brotli 的浏览器继续走原有响应，`python3 tools/serve.py site`
也支持相同的协商。

## 4. 建议加的访问保护

曲目、封面、jubeat marker 的版权属于 KONAMI 及各素材作者，公开挂在公网等于对外分发。
建议在站点配置里打开 Basic Auth 或 IP 白名单（示例见配置文件注释），只给自己用。

## 5. 验证

```bash
curl -I  https://your-domain/data/library.json     # 200 + Content-Encoding: gzip
curl -r 0-1023 -o /dev/null -w '%{http_code}\n' \
     https://your-domain/media/audio/jubeat/Crosswind.ogg   # 206
```

浏览器打开站点，能看到曲目列表（带封面缩略图）就说明通了。

## 流量估算（实测数据）

| 动作 | 流量 |
|---|---|
| 曲库索引（一次） | **约 307 KiB**（gzip） |
| 列表封面 | **~9 KB/张**（96px 缩略图；未生成时退回 150 KB 原图） |
| 选一首歌：谱面 + 封面 | ~15 KB + 150 KB |
| 听一遍 | ~1.2 MB（Opus 80k VBR） |

典型一次试听 ≈ **2 MB**；1 TB/月流量约等于 50 万次试听，所以带宽不是瓶颈，
真正需要控制的是「别被搜索引擎/陌生人刷」——加鉴权即可。

## 更新曲库

```bash
# 本机
# 把新增曲目放进 <曲库目录>，并同步 data/library.json 等索引
python3 tools/build_directory.py --library <曲库目录> --out site
rsync -av --delete site/ root@server:/www/wwwroot/jubeat/site/
```

nginx 无需重启（同名文件覆盖即可；前端静态文件是 `no-cache` + ETag，会立即生效）。

## 接了 Cloudflare CDN 之后

线上（ub.thregren.world）目前是 `CF 代理 → 源站 nginx`，实测下来有几点要注意：

### 1. 让限流和日志按真实访客 IP 算（必须）

CDN 之后源站看到的客户端 IP 全是 CF 边缘的（162.159.x.x 之类），于是：

- 访问日志里记不到真实访客
- `limit_req` / `limit_conn` 变成「所有走同一个边缘节点的用户共用一个桶」，
  音频那个 `4r/s burst=20` / `limit_conn 8` 很容易误伤正常用户

做法：把 [cloudflare-realip.conf](cloudflare-realip.conf) 存到 nginx 能读的位置，
在站点 server 块里 include 一次：

```nginx
include /www/server/panel/vhost/nginx/snippets/cloudflare-realip.conf;
```

它用 CF 官方 IP 段（`https://www.cloudflare.com/ips-v4` 与 `/ips-v6`，官方会变，建议定期同步）
配 `real_ip_header CF-Connecting-IP`。因为只在连接来自 CF 段时才信任这个头，
别人直连源站伪造这个头没有用。

### 2. `.json` 默认不会被 CF 缓存（要在面板加 Cache Rule）

CF 免费版默认**只按文件扩展名决定缓存**，它的默认列表里有 `.js/.css/.ogg/.png/.jpg` 这些，
**没有 `.json`**。所以 `/data/library.json`（约 307 KiB gzip 后）和每张谱面 json 目前是
`cf-cache-status: DYNAMIC`——每次访问都回源。

在本站 nginx 里已经把 `/data/*.json` 的响应头改成：

```
Cache-Control: public, max-age=0, s-maxage=30, stale-while-revalidate=60
```

（浏览器每次都回源校验 → 改谱立即生效；CDN 可以存 30 秒。）

但要让 CF 真的缓存它，还需要在 Cloudflare 面板加一条 **Cache Rule**：

```
Rules → Cache Rules → Create rule
  名称：jubeat data json
  匹配：URI Path  matches  ^/data/.*\.json$
  然后：Cache eligibility → Eligible for cache
        Edge TTL → Override origin，30 seconds
        Browser TTL → Respect origin
```

加完之后 `/data/*.json` 就应该是 `HIT`，`library.json` 那 115 KB 不再每次回源。

（前端「重新读取」按钮走的是 `?reindex=1`，那是另一个缓存键，点了仍然是新的。）

### 3. 顺带说明

- **命令行 curl（LibreSSL）会被 CF 重置 TLS 握手**，测的时候要用真实浏览器，
  或者用 Chrome 的 `--headless` 打 CDP
- CF 在中国大陆没有节点，国内访客通常落在香港/日本/新加坡的 POP。
  实测国内到边缘的 RTT 大约 200–500 ms——**小文件（HTML/JSON）不一定比直连上海源站快**，
  CDN 在这里的真正收益是「音源/封面这些大文件缓存住 + 源站带宽和并发压力下降」
- 想彻底挡住「直连源站绕过 CDN」，要在腾讯云安全组里只放行 Cloudflare 的 IP 段
  （v4 + v6 都要），否则别人仍可绕过 CDN 拿源站 IP 直接拉音频

### 4. CF 的缓存键如果忽略 query string，`?v=` 就整条失效（踩过）

现象：发版后传了新 `app.js`、`index.html` 里的 `?v=` 也改了，但页面上还是旧行为。

实测（用真实浏览器，命令行 curl 会被 CF 重置握手）：

| 请求 | cf-cache-status | age | 内容 |
|---|---|---|---|
| `/static/app.js?v=0.5.20` | HIT | 623 | 旧 |
| `/static/app.js?v=<随机>` | HIT | 623 | 同上（哈希一致） |
| `/static/app.js`（无 query） | HIT | 623 | 同上 |

三种 URL 返回同一份缓存、同一个 age → **CF 的缓存键里没有 query string**，
所以 `index.html` 换 `?v=` 也拿不到新文件，只能等边缘 TTL 过期或手动 purge。
（多半是加了「Cache Everything」类规则时顺手勾了忽略 query string。）

两种解法，任选：

- **推荐**：Cache Rules → 对应规则 → Cache Key → **Query String 设为 Include**。
  之后 `?v=` 立刻生效，`/static/` 的 `Cache-Control` 写成 `no-cache` 就行。
- **不动 CF**：把边缘 TTL 设短（本站现在是 `public, max-age=43200, s-maxage=300`，
  浏览器 12h、边缘 5 分钟），发版后最多 5 分钟自动生效。

另外两点：

- **CF 的 Purge 只清边缘**，浏览器自己那份（上面的 `max-age=43200`）还在。
  验证发版有没有生效，要用无痕窗口 / 新 profile，或者 `fetch(url, {cache:"no-store"})`。
- 即使边缘 TTL 改成 5 分钟，**已经在缓存里的旧条目仍会按它当初的 TTL 活着**，
  所以改配置那次还得手动 purge 一次。

保音调变速：安全响应头中的 `media-src` 需要允许 `blob:`，用于播放本地已下载的音频；`script-src` 允许本站脚本，并使用 SHA-256 精确授权入口内的首拍预载脚本。`connect-src` 只允许本站。内核安全更新需要在维护窗口重启后生效。

### 整站切换

将完整站点构建到单独的版本目录，首页和分享页由构建共用的 HTML 模板生成。
Nginx 的 `root` 指向固定软链接，例如 `/srv/jubeat/current`。访客统计的存储目录和 FastCGI 入口放在版本目录之外。
生成新版本后运行 `python3 tools/activate_web_release.py --release /srv/jubeat/releases/新版本 --entry /srv/jubeat/current`。
命令先校验构建产物，再原子替换软链接。保留上一版本目录，回滚时可以用同一个命令指回它。
从现有实体目录切换时，先建立独立的软链接入口并调整 Nginx 的 `root`。
