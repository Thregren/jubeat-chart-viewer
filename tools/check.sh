#!/bin/sh
# 一条命令跑完全部自测。改完代码跑 `tools/check.sh`，发版前跑 `tools/check.sh --release`。
#
#   tools/check.sh              快：JS 语法 / core 单测 / Range 三实现一致性 / 版本号
#   tools/check.sh --site       再加上已有 ./site 的完整性检查（构建完、部署后）
#   tools/check.sh --full       再加上「临时建一个小站点 + 两种部署模式的接口冒烟」
#   tools/check.sh --release    = --full + PHP 入口冒烟（必须安装 php）
#
# 这里不含 Electron 打包（那要 GUI / 几分钟），打包单独跑 tools/pack_desktop.sh。
set -u

REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO" || exit 1
PY=${PYTHON:-python3}

WANT_SITE=0
WANT_FULL=0
WANT_PHP=0
for arg in "$@"; do
  case "$arg" in
    --site) WANT_SITE=1 ;;
    --full) WANT_SITE=1; WANT_FULL=1 ;;
    --release) WANT_SITE=1; WANT_FULL=1; WANT_PHP=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

FAILED=""
SKIPPED=""

run() {                       # run <说明> <命令…>
  desc=$1
  shift
  printf '\n\033[1m▸ %s\033[0m\n' "$desc"
  if "$@"; then
    return 0
  fi
  FAILED="$FAILED
  ✗ $desc"
}

skip() { SKIPPED="$SKIPPED
  · $1: $2"; printf '\n\033[2m▸ %s —— 跳过（%s）\033[0m\n' "$1" "$2"; }

# ── 1. 前端语法 ───────────────────────────────────────────────
check_js() {
  for f in jubeat_viewer/player/static/*.js electron/*.js; do
    node --check "$f" || return 1
  done
  echo "语法 OK：$(ls jubeat_viewer/player/static/*.js electron/*.js | wc -l | tr -d ' ') 个文件"
}
run "前端 JS 语法（node --check）" check_js

# ── 2. 前端纯逻辑单测 ─────────────────────────────────────────
run "前端、平台与录制纯逻辑单测" node --test tools/test_*.mjs
run "发布入口保留与分享页同步" "$PY" tools/test_finalize_frontend.py
run "分享页面、封面及路径安全" "$PY" tools/test_share_pages.py
run "Cloudflare 实访 IP 网段同步与校验" "$PY" -m unittest tools/test_cloudflare_realip.py
run "离线 IP 地区库读取边界" "$PY" -m unittest tools/test_ip2region.py
run "访客聚合报告与匿名地区统计" "$PY" -m unittest tools/test_visitor_report.py

run "开放目录曲库、WAV Range 与缺失素材" "$PY" tools/test_directory_library.py
run "母库转码与精简目录曲库" "$PY" tools/test_compress_directory.py

run "PWA manifest 与安装图标" "$PY" tools/test_pwa_assets.py

run "资源预算与增量索引" "$PY" tools/test_resource_limits.py
run "版本索引、音频信息与无损 marker 图集" "$PY" tools/test_web_assets.py
run "旧版恢复 marker 的合并导入" "$PY" tools/test_import_official_markers.py
run "录制合流时间核验" "$PY" tools/test_recording_audit.py
run "录制时间轴" "$PY" tools/test_recording_timeline.py
run "录制片尾定格" "$PY" tools/test_recording_freeze.py
run "资源版本、历史清理与便携包" "$PY" tools/test_build_assets.py
run "HTTP、缓存与公开索引完整性" "$PY" tools/test_server_integrity.py

run "缓存并发与原子写入" "$PY" tools/test_media_concurrency.py

run "共享版本资料一致性" "$PY" tools/version_data.py --check
run "iOS 15 CAF/Opus 与 WebM/Opus 兼容音源" "$PY" tools/test_audio_compat.py

run "内容增量、封面门禁与缓存清理" "$PY" tools/test_asset_build.py

run "预览路径隔离与 Range" "$PY" tools/test_preview_security.py

run "构建失败与发布回滚" "$PY" tools/test_build.py
run "COS 发布切换与恢复" "$PY" tools/test_cos_activation.py
run "分卷与公共包原子发布" "$PY" tools/test_package_publication.py

# ── 3. Range / 路径穿越三实现一致性 ──────────────────────────
run "Range + 路径穿越（python3 tools/test_range.py）" "$PY" tools/test_range.py
run "缓存响应头一致性（python3 tools/test_cache_headers.py）" "$PY" tools/test_cache_headers.py

# ── 4. Python 语法 ───────────────────────────────────────────
# 字节码写到临时目录，别把 __pycache__ 弄进仓库
check_py() {
  cache=$(mktemp -d)
  PYTHONPYCACHEPREFIX="$cache" "$PY" -m py_compile \
    jubeat_viewer/player/*.py deploy/visitors/*.py tools/*.py || return 1
  rm -rf "$cache"
  echo "语法 OK：$(ls jubeat_viewer/player/*.py tools/*.py | wc -l | tr -d ' ') 个文件"
}
run "Python 语法（py_compile）" check_py

# ── 5. 版本号一致性 ──────────────────────────────────────────
run "版本号（VERSION → index.html ?v= / electron 包）" "$PY" tools/set_version.py --check

# ── 6. 可选：已有站点 / 端到端 / PHP ─────────────────────────
if [ "$WANT_SITE" = 1 ]; then
  if [ -f site/index.html ]; then
    run "站点完整性（tools/verify_site.py）" "$PY" tools/verify_site.py --quiet
  else
    skip "站点完整性" "没有 ./site，先跑 tools/build_site.py"
  fi
fi

if [ "$WANT_FULL" = 1 ]; then
  if [ -d android ]; then
    run "Android 事务导入与连接回收" "$PY" tools/test_android_resources.py --network
  fi
  run "Python 服务连接回收" "$PY" tools/test_python_server.py
  run "静态服务连接与流释放" node --test tools/test_server_resources.mjs
  run "端到端冒烟（tools/smoke_test.py --build --fixture）" "$PY" tools/smoke_test.py --build --fixture
  if [ -f tools/browser/node_modules/playwright/index.mjs ]; then
    check_pwa_canvas() {
      if [ -z "${BROWSER_EXECUTABLE:-}" ]; then
        for candidate in \
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
          "/usr/bin/google-chrome" \
          "/usr/bin/chromium"
        do
          if [ -x "$candidate" ]; then
            BROWSER_EXECUTABLE=$candidate
            export BROWSER_EXECUTABLE
            break
          fi
        done
      fi
      fixture=$(mktemp -d)
      "$PY" tools/browser_fixture.py --out "$fixture" --sync-audio || return 1
      port=$("$PY" -c "import sys; sys.path.insert(0,'tools'); from smoke_test import free_port; print(free_port())") || return 1
      base="http://127.0.0.1:$port/"
      "$PY" tools/serve.py "$fixture/site" --port "$port" >"$fixture/server.log" 2>&1 &
      server_pid=$!
      trap 'kill "$server_pid" 2>/dev/null || true' EXIT HUP INT TERM
      "$PY" -c "import sys; sys.path.insert(0,'tools'); from smoke_test import wait_ready; sys.exit(0 if wait_ready(int(sys.argv[1])) else 1)" "$port" \
        && node tools/browser/pwa-canvas-regression.mjs "$base" \
        && node tools/browser/version-picker-regression.mjs "$base" \
        && node tools/browser/density-touch-regression.mjs "$base" \
        && node tools/browser/library-order-regression.mjs "$base" \
        && node tools/browser/library-controls-regression.mjs "$base" \
        && node tools/browser/memo-download-regression.mjs "$base" \
        && node tools/browser/record-bootstrap-regression.mjs "$base" \
        && JUBEAT_PREVIEW_URL="$base" node tools/browser/check-audio-rate.mjs \
        && JUBEAT_PREVIEW_URL="$base" node tools/browser/speed-seek-regression.mjs
      result=$?
      if [ "$result" != 0 ]; then cat "$fixture/server.log"; fi
      kill "$server_pid" 2>/dev/null || true
      trap - EXIT HUP INT TERM
      rm -rf "$fixture"
      return "$result"
    }
    run "Android Chrome PWA 序号与倒计时像素回归" check_pwa_canvas
  else
    skip "Android Chrome PWA 像素回归" "先在 tools/browser 运行 npm ci"
  fi
fi

if [ "$WANT_PHP" = 1 ]; then
  if command -v php >/dev/null 2>&1; then
    run "PHP 入口冒烟（tools/php_smoke_test.py）" "$PY" tools/php_smoke_test.py
    run "访客统计 HTTP、去重与私有日志" "$PY" tools/test_visitors_http.py
  else
    run "PHP 发布检查要求解释器" sh -c 'echo "--release 必须安装 php；本地开发可运行 --full" >&2; exit 1'
  fi
fi

echo
if [ -n "$FAILED" ]; then
  printf '\033[31m检查未通过：%s\033[0m\n' "$FAILED"
  exit 1
fi
if [ -n "$SKIPPED" ]; then printf "已跳过（未验证）：%s\n" "$SKIPPED"; fi
printf '\033[32m✓ 已执行检查全部通过\033[0m\n'
