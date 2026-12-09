#!/usr/bin/env python3
"""端到端自测：静态站点 + 开发服务器两种模式都跑一遍关键接口。

    python3 tools/smoke_test.py            # 用现有 ./site（没有就先建一个小的）
    python3 tools/smoke_test.py --build    # 先构建一个只有 5 首的临时站点再测

检查项：首页/前端资源、曲库索引、marker 清单、谱面、音源（整条 + Range）、封面、缩略图、
缓存头、gzip 与 ETag/304、以及不存在的路径要 404。
"""
from __future__ import annotations

import argparse
import io
import random
import struct
import wave
import zlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PLAYER_DIR = REPO / "jubeat_viewer" / "player"

LOCAL_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))

PASS, FAIL = "\033[32m✓\033[0m", "\033[31m✗\033[0m"


class Checker:
    def __init__(self) -> None:
        self.failed: list[str] = []
        self.count = 0

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.count += 1
        print(f"  {PASS if ok else FAIL} {name}" + (f"  [{detail}]" if detail and not ok else ""))
        if not ok:
            self.failed.append(name)
        return ok


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def fetch(url: str, headers: dict | None = None, method: str = "GET"):
    req = urllib.request.Request(url, headers=headers or {}, method=method)
    try:
        with LOCAL_HTTP.open(req, timeout=15) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read()


def wait_ready(port: int, timeout: float = 25.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            status, _, _ = fetch(f"http://127.0.0.1:{port}/")
            if status == 200:
                return True
        except Exception:
            pass
        time.sleep(0.3)
    return False


def run_suite(base: str, c: Checker, *, label: str, expect_gzip: bool,
              expect_dev_routes: bool = False, song_id: str | None = None) -> dict:
    print(f"\n[{label}] {base}")
    status, _, body = fetch(base + "/")
    c.check("首页 200 且是 HTML", status == 200 and b"<!DOCTYPE html>" in body, f"{status}")

    status, _, body = fetch(base + "/static/app.js")
    c.check("前端 app.js", status == 200 and b"drawMarkers" in body, f"{status} {len(body)}B")

    status, hdrs, body = fetch(base + "/data/library.json")
    ok = status == 200
    songs = []
    if ok:
        try:
            catalog = json.loads(body)
            songs = list(catalog["songs"])
            for rel in catalog.get("versionIndexes", []):
                code, _, part = fetch(base + "/" + urllib.parse.quote(rel))
                if code != 404:
                    if code != 200:
                        raise ValueError(f"{rel} HTTP {code}")
                    songs.extend(json.loads(part)["songs"])
            c.check("曲库的曲目 ID 唯一", len({song["id"] for song in songs}) == len(songs))
        except Exception as exc:
            ok = False
            print("    JSON 解析失败:", exc)
    c.check("曲库索引可用", ok and len(songs) > 0, f"{status} {len(songs)} 首")
    c.check("曲库索引支持缓存校验", bool(hdrs.get("ETag")) and hdrs.get("Cache-Control") == "no-cache")
    if hdrs.get("ETag"):
        if expect_dev_routes:
            time.sleep(1.05)  # 重复请求跨秒仍应使用已安装索引的 ETag
        status, _, _ = fetch(base + "/data/library.json", {"If-None-Match": hdrs["ETag"]})
        c.check("ETag 命中返回 304", status == 304, str(status))
    if expect_gzip:
        s2, h2, b2 = fetch(base + "/data/library.json", {"Accept-Encoding": "gzip"})
        c.check("索引支持 gzip", h2.get("Content-Encoding") == "gzip" and len(b2) < len(body),
                f"{len(b2)}B vs {len(body)}B")

    status, _, body = fetch(base + "/data/markers.json")
    n_markers = 0
    try:
        # 清单是「一套设计一个入口」（designs），不是老版本那种「一张 sheet」。
        # 这里以前读的还是旧字段，于是这一项从 marker 改版起就一直报 0 个。
        n_markers = len(json.loads(body).get("designs") or [])
    except Exception:
        pass
    c.check("marker 清单", status == 200 and n_markers > 0, f"{status} {n_markers} 个")

    song = next((s for s in songs if s.get("charts") and (song_id is None or s["id"] == song_id)), None)
    if not c.check("找到待测谱面", song is not None, song_id or "曲库没有可测谱面"):
        return {}
    assets = song.get("assets") or {}

    def url_of(rel):
        return "/".join(urllib.parse.quote(part) for part in str(rel).split("/"))

    chart = song["charts"][-1]
    chart_rel = assets.get("chart:" + chart["code"])
    if chart_rel:
        status, _, body = fetch(f"{base}/{url_of(chart_rel)}")
        ok = status == 200
        if ok:
            try:
                json.loads(body)
            except Exception:
                ok = False
        c.check("谱面 JSON", ok, f"{status} {len(body)}B")
    else:
        c.check("谱面路径已声明", False, "索引里没有 assets.chart:" + chart["code"])

    audio_rel = assets.get("audio")
    if audio_rel:
        status, hdrs, body = fetch(f"{base}/{url_of(audio_rel)}")
        c.check("音源整条", status == 200 and len(body) > 100_000, f"{status} {len(body)}B")
        c.check("音源 Accept-Ranges", hdrs.get("Accept-Ranges") == "bytes", str(hdrs.get("Accept-Ranges")))
        status, hdrs, body = fetch(f"{base}/{url_of(audio_rel)}", {"Range": "bytes=1000-2999"})
        c.check("音源 Range 206", status == 206 and len(body) == 2000, f"{status} {len(body)}B")
        c.check("Content-Range 正确",
                str(hdrs.get("Content-Range", "")).startswith("bytes 1000-2999/"), str(hdrs.get("Content-Range")))

    cover_rel = assets.get("cover")
    if cover_rel:
        status, _, body = fetch(f"{base}/{url_of(cover_rel)}")
        c.check("封面原图", status == 200 and len(body) > 1000, f"{status} {len(body)}B")

    if expect_dev_routes:
        # 开发服务器另外提供按曲目 id 推导的路径（前端在资源缺失时的回退）：
        #   media/audio|cover|thumb/<曲目 id>[.ext]
        stem_q = "/".join(urllib.parse.quote(p) for p in song["id"].split("/"))
        status, _, body = fetch(f"{base}/media/audio/{stem_q}.ogg")
        c.check("开发服务器按曲目取音源", status == 200 and len(body) > 100_000, f"{status} {len(body)}B")
        if cover_rel:
            ext = os.path.splitext(cover_rel)[1].lower() or ".png"
            status, _, body = fetch(f"{base}/media/cover/{stem_q}{ext}")
            c.check("开发服务器按曲目取封面", status == 200 and len(body) > 1000, f"{status} {len(body)}B")
            status, headers, body = fetch(f"{base}/media/thumb/{stem_q}.jpg")
            if thumb_rel := assets.get("thumb"):
                declared_status, declared_headers, declared_body = fetch(f"{base}/{url_of(thumb_rel)}")
                c.check("开发服务器复用目录缩略图",
                        status == declared_status == 200 and bool(body) and body == declared_body
                        and headers.get("Content-Type") == declared_headers.get("Content-Type"),
                        f"{status} {len(body)}B")
            else:
                c.check("开发服务器现场生成缩略图",
                        status == 200 and body[:2] == b"\xff\xd8" and len(body) < 100_000,
                        f"{status} {len(body)}B")

    status, _, _ = fetch(base + "/media/audio/../music/../nope.ogg")
    c.check("非法路径 404/400", status in (400, 404), str(status))
    status, _, _ = fetch(base + "/data/charts/does-not-exist/EXT.json")
    c.check("不存在曲目 404", status in (400, 404), str(status))
    return song


def make_fixture(root: Path) -> dict[str, str]:
    """自足的测试曲库（开放目录格式）+ marker 素材，不依赖私人曲库或游戏资源。

    以前这里造的是 `.mcz` 压缩包，走的是已下线的旧构建通道。现在默认曲库是
    `data/library.json` + 显式资源路径，所以 fixture 也按这个形状造：
    每个曲目一个目录，谱面 / 音源 / 封面各自是独立文件。
    """
    library = root / "library"
    markers = root / "markers"
    design = markers / "tex_l44_tm0000"
    design.mkdir(parents=True)
    rng = random.Random(42)
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    pixels = b"".join(b"\0" + rng.randbytes(320 * 3) for _ in range(320))
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 320, 320, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))
    for channel in ("MA", "H4"):
        (design / f"TM0000_{channel}00.png").write_bytes(png)
    (markers / "manifest.json").write_text(json.dumps({"designs": [{
        "dir": design.name, "prefix": "TM0000", "ma": 1, "h": {"4": 1}, "fr": 0
    }]}))
    audio = io.BytesIO()
    with wave.open(audio, "wb") as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000)
        out.writeframes(rng.randbytes(16000 * 2 * 20))
    wav = audio.getvalue()

    songs = []
    for i in range(5):
        song_id = f"fixture/Fixture {i}"          # 带空格和斜杠：顺便测 URL 编码
        base = f"songs/{song_id}"
        folder = library / base
        (folder / "charts").mkdir(parents=True)
        chart = {"meta": {"song": {"title": f"Fixture {i}", "artist": "Smoke test " * 20}},
                 "note": [{"index": n % 16, "beat": [n, 0, 1]} for n in range(32)]}
        (folder / "charts" / "EXT.json").write_text(json.dumps(chart))
        (folder / "bgm.wav").write_bytes(wav)
        (folder / "cover.png").write_bytes(png)
        songs.append(dict(
            id=song_id, title=f"Fixture {i}", artist="Smoke test " * 20, version="fixture",
            category="fixture", resourceOnly=False, missing=[], cover="cover.png",
            charts=[dict(code="EXT", level="10", notes=32, holds=0)],
            assets={"audio": f"{base}/bgm.wav", "cover": f"{base}/cover.png",
                    "chart:EXT": f"{base}/charts/EXT.json"},
        ))
    (library / "data").mkdir(parents=True)
    (library / "data" / "library.json").write_text(json.dumps({
        "format": "jubeat-directory-v1", "version": 1,
        "songs": songs, "versions": ["fixture"], "versionIndexes": [],
    }, ensure_ascii=False))
    return {"JUBEAT_LIBRARY": str(library), "JUBEAT_MARKERS": str(markers),
            "JUBEAT_CACHE": str(root / "cache")}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true", help="先构建一个 5 首的临时站点")
    ap.add_argument("--site", default=str(REPO / "site"))
    ap.add_argument("--song", help="指定用于检查谱面和媒体的曲目 ID")
    ap.add_argument("--fixture", action="store_true", help="使用生成的五首测试曲及图片，不依赖私人曲库")
    args = ap.parse_args()

    c = Checker()
    procs: list[subprocess.Popen] = []
    tmp_ctx = None
    site = Path(args.site)

    env = dict(os.environ)
    if args.build or args.fixture or not (site / "index.html").is_file():
        tmp_ctx = tempfile.TemporaryDirectory(prefix="jv-smoke-")
        site = Path(tmp_ctx.name) / "site"
        if args.fixture:
            env.update(make_fixture(Path(tmp_ctx.name) / "fixture"))
        print(f"构建测试站点（5 首）→ {site}")
        r = subprocess.run([sys.executable, str(REPO / "tools" / "build_site.py"),
                            "--library", env["JUBEAT_LIBRARY"], "--out", str(site)],
                           capture_output=True, text=True, env=env)
        # 构建只要退出码非 0 就是失败，没有「部分成功」这种状态。
        if r.returncode != 0:
            print(f"构建失败：returncode={r.returncode}", file=sys.stderr)
            print(r.stdout[-2000:], r.stderr[-2000:], file=sys.stderr)
            return 1

    try:
        # —— 静态站点模式 ——
        port_static = free_port()
        procs.append(subprocess.Popen(
            [sys.executable, str(REPO / "tools" / "serve.py"), str(site), "--port", str(port_static)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        if wait_ready(port_static):
            run_suite(f"http://127.0.0.1:{port_static}", c, label="静态站点", expect_gzip=False, song_id=args.song)
        else:
            c.check("静态服务器启动", False, "超时")

        # —— 开发服务器模式（直接读开放目录曲库）——
        if (PLAYER_DIR / "config.py").is_file():
            port_dev = free_port()
            dev_env = dict(env, JUBEAT_PORT=str(port_dev))
            procs.append(subprocess.Popen([sys.executable, str(PLAYER_DIR / "server.py")],
                                          cwd=str(REPO), env=dev_env,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            if wait_ready(port_dev, timeout=60):
                run_suite(f"http://127.0.0.1:{port_dev}", c, label="开发服务器", expect_gzip=True,
                          expect_dev_routes=True, song_id=args.song)
            else:
                c.check("开发服务器启动", False, "超时")
    finally:
        for p in procs:
            p.terminate()
        for p in procs:
            try:
                p.wait(timeout=5)
            except Exception:
                p.kill()
        if tmp_ctx:
            tmp_ctx.cleanup()

    print()
    if c.failed:
        print(f"{FAIL} {len(c.failed)}/{c.count} 项失败：" + "、".join(c.failed))
        return 1
    print(f"{PASS} 全部 {c.count} 项通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
