"""磁盘缓存、原子写入、HTTP Range 与响应发送。"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import mimetypes
import os
import posixpath
import re
import socket
import threading
import tempfile
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from source_revision import source_revision

# Fixed lock stripes stay bounded and cannot be evicted while a caller holds
# a reference but has not acquired it yet. Hash collisions only serialize work.
_MEMBER_LOCKS = tuple(threading.Lock() for _ in range(256))

# 构建产物一律 0644：站点由 nginx（www 用户）读取，而 rsync -a 会保留权限。
# mkstemp 建的是 0600，不显式改的话「文件在但 403」。
DEFAULT_FILE_MODE = 0o644


class BoundedHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    max_connections = 48

    def __init__(self, *args, **kwargs):
        self.connections = set()
        self.connection_lock = threading.Lock()
        super().__init__(*args, **kwargs)

    def process_request(self, request, address):
        with self.connection_lock:
            if len(self.connections) >= self.max_connections:
                self.shutdown_request(request)
                return
            self.connections.add(request)
        try:
            request.settimeout(30)
            super().process_request(request, address)
        except BaseException:
            self._release(request)
            self.shutdown_request(request)
            raise

    def _release(self, request):
        with self.connection_lock:
            self.connections.discard(request)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self._release(request)

    def server_close(self):
        with self.connection_lock:
            connections = list(self.connections)
        for conn in connections:
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            conn.close()
        super().server_close()


def lock_for(key: str) -> threading.Lock:
    digest = hashlib.blake2b(key.encode("utf-8", "surrogatepass"), digest_size=2).digest()
    return _MEMBER_LOCKS[int.from_bytes(digest, "big") % len(_MEMBER_LOCKS)]


def guess_ctype(name: str) -> str:
    return mimetypes.guess_type(name)[0] or "application/octet-stream"


def unquote_path(rel: str) -> str:
    """URL 路径解百分号编码（曲名里有空格、日文等）。"""
    try:
        return unquote(rel)
    except Exception:
        return rel


def cache_key(*parts: str) -> str:
    h = hashlib.sha1()
    for p in parts:
        h.update(p.encode("utf-8", "surrogatepass"))
        h.update(b"\x00")
    return h.hexdigest()[:20]


def safe_join(root: Path, rel: str) -> Path:
    """把 URL 里的相对路径安全地拼到 root 下，挡住 ../ 穿越。"""
    rel = (rel or "").replace("\\", "/").lstrip("/")
    rel = posixpath.normpath(rel)
    if rel in (".", ""):
        rel = "."
    if rel.startswith(".."):
        raise ValueError("path escapes root")
    dest = (root / rel).resolve()
    root_res = root.resolve()
    if dest != root_res and root_res not in dest.parents:
        raise ValueError("path escapes root")
    return dest


def member_is_fresh(cached: Path, source: Path) -> bool:
    """A cache is valid only for the exact source and fully published file."""
    try:
        if not cached.is_file() or cached.stat().st_size == 0:
            return False
        stamp = json.loads(_revision_file(cached).read_text(encoding="utf-8"))
        return (isinstance(stamp, dict)
                and stamp.get("source") == source_revision(source)
                and stamp.get("cached") == source_revision(cached))
    except (OSError, ValueError, TypeError):
        return False


def _revision_file(cached: Path) -> Path:
    return cached.with_name(cached.name + ".revision.json")


def mark_member_fresh(cached: Path, source: Path, revision: str) -> None:
    """Publish validation last; interrupted writes are never reusable caches."""
    if source_revision(source) != revision:
        raise OSError("Source changed while generating media")
    write_atomic(_revision_file(cached), json.dumps({
        "source": revision, "cached": source_revision(cached),
    }, separators=(",", ":")).encode("utf-8"))


def write_atomic(path: Path, data: bytes, mode: int | None = DEFAULT_FILE_MODE,
                 skip_identical: bool = False) -> None:
    """原子写文件，并把权限固定成站点可读的 0644（构建产物唯一一份实现）。

    * `mode=None` 表示保留目标文件原有的权限（入口页那种「部署后可能被改过
      权限」的文件用这个）；目标不存在时退回 0644。
    * `skip_identical=True` 时先比内容，一样就不动文件 —— 分享页有两千多个，
      重建时没必要每个都改一次 mtime。

    以前这里不给 mkstemp 的 0600 补 chmod，os.replace 会把权限一起带过去：
    构建产物经 `rsync -a` 同步到服务器后仍是 0600，nginx 以 www 运行就 403
    （deploy/README.md 专门为音频目录交代 chown/chmod，说明这个坑踩过）。
    仓库里另外三份原子写（分享页 / 入口页 / 精简库）已统一到这一份。
    """
    if skip_identical:
        try:
            # 先比大小：绝大多数「改过了」的文件长度就不同，不必读整份
            if path.stat().st_size == len(data) and path.read_bytes() == data:
                return
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    if mode is None:
        try:
            mode = path.stat().st_mode & 0o777
        except OSError:
            mode = DEFAULT_FILE_MODE
    # mkstemp reserves a unique name across threads and processes.
    fd, name = tempfile.mkstemp(prefix=path.name + ".tmp-", dir=path.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


# Range 值的形状：恰好一个短横线，两侧要么是纯数字要么是空。
# 三份实现（这里 / electron/site-server.js / deploy/php）共用同一套语义，
# 一致性由 tools/test_range.py 用同一张用例表守着。
# 必须用 [0-9] 而非 \d：Python 的 \d 默认匹配 Unicode 十进制数字（阿拉伯-印度、
# 全角等），而 Node 的 /^\d+$/ 与 PHP 非 u 模式的 PCRE 只认 ASCII；用 \d 会让
# 同一请求在开发服务器走 206、在线上走 200。
_RANGE_SPEC = re.compile(r"([0-9]*)-([0-9]*)")


def parse_range(header: str, size: int) -> tuple[int, int] | None:
    """解析单段 Range，返回闭区间 (start, end)；不支持/非法返回 None。

    以前这里是 int() 硬转：`bytes=0 - 99` 这种带空格的脏值会被 int() 自己 strip
    掉而放行，Node / PHP 两份实现都判非法 —— 同一个音频在三种部署下会不会走 206
    就不一致了。现在统一成严格正则（仍然容忍整个值首尾的空白，那是 RFC 允许的 OWS）。
    """
    h = (header or "").strip()
    m = _RANGE_SPEC.fullmatch(h[6:].strip()) if h.startswith("bytes=") else None
    if m is None or size <= 0:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s == "":
        return None
    if start_s == "":
        n = int(end_s)
        if n <= 0:
            return None
        start, end = max(0, size - n), size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else size - 1
    if start < 0 or start >= size:
        return None
    end = min(end, size - 1)
    if end < start:
        return None
    return start, end


COPY_CHUNK = 256 * 1024


_TEXT_BR_RE = re.compile(r"(?:static/[^/]+\.[a-f0-9]{20}\.(?:js|css|json)|data/versions/[^/]+\.[a-f0-9]{20}\.json)")


def text_brotli_asset(rel: str) -> bool:
    """Recognize the original URL of a negotiated, content-hashed text asset."""
    return _TEXT_BR_RE.fullmatch(rel) is not None


def accepts_encoding(value: str, coding: str = "gzip") -> bool:
    wildcard = False
    for encoding in value.lower().split(","):
        name, _, parameter = encoding.partition(";")
        name = name.strip()
        if name not in (coding, "*"):
            continue
        try:
            enabled = not parameter or (parameter.strip().startswith("q=") and 0 < float(parameter.strip()[2:]) <= 1)
        except ValueError:
            enabled = False
        if name == coding:
            return enabled
        wildcard = enabled
    return wildcard


def not_modified(handler, headers: dict) -> bool:
    validators = handler.headers.get("If-None-Match", "").strip()
    if validators != "*" and headers["ETag"].removeprefix("W/") not in re.findall(r'"[^"]*"', validators):
        return False
    handler.send_response(304)
    for key, value in headers.items():
        handler.send_header(key, value)
    handler.end_headers()
    return True


def prepare_file_response(handler, source, ctype: str, extra: dict | None = None):
    """Send headers from the open file and return the stream and response length."""
    try:
        stat = os.fstat(source.fileno())
        size = stat.st_size
        range_header = handler.headers.get("Range", "")
        byte_range = parse_range(range_header, size)
        tag = f'W/"{stat.st_dev:x}-{stat.st_ino:x}-{size:x}-{stat.st_mtime_ns:x}-{stat.st_ctime_ns:x}"'
        headers = {"ETag": tag, **(extra or {})}
        mime = ctype.partition(";")[0]
        compress = mime.startswith("text/") or mime in {"application/json", "application/javascript", "image/svg+xml"}
        precompressed = "Content-Encoding" in headers
        length = size
        if compress:
            headers["Vary"] = "Accept-Encoding"
        if not_modified(handler, headers):
            source.close()
            return None, 0
        headers.update({"Content-Type": ctype, "Accept-Ranges": "none" if precompressed else "bytes"})
        if byte_range is not None:
            start, end = byte_range
            length = end - start + 1
            source.seek(start)
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        elif compress and not precompressed and not range_header and 1024 <= size <= 2 * 1024 * 1024 and accepts_encoding(
                handler.headers.get("Accept-Encoding", "")):
            body = source.read(size)
            # Content-hashed indexes trade a small amount of CPU for fewer startup bytes.
            hashed_json = mime == "application/json" and re.search(r"\.[a-f0-9]{20}\.json$", str(source.name))
            encoded = gzip.compress(body, compresslevel=5 if hashed_json else 1, mtime=0)
            if len(body) == size and len(encoded) < size:
                source.close()
                source = io.BytesIO(encoded)
                length = len(encoded)
                headers["Content-Encoding"] = "gzip"
            else:
                source.seek(0)
        handler.send_response(206 if byte_range is not None else 200)
        for key, value in headers.items():
            handler.send_header(key, value)
        handler.send_header("Content-Length", str(length))
        handler.end_headers()
        return source, length
    except BaseException:
        source.close()
        raise


def copy_file_body(handler, source, remaining: int) -> None:
    try:
        while remaining > 0:
            chunk = source.read(min(COPY_CHUNK, remaining))
            if not chunk:
                handler.close_connection = True
                break
            handler.wfile.write(chunk)
            remaining -= len(chunk)
    except OSError:
        # This connection cannot carry another response after a partial body.
        handler.close_connection = True


def stream_file(handler, path: Path, ctype: str, extra: dict | None = None) -> None:
    source, length = prepare_file_response(handler, open(path, "rb"), ctype, extra)
    if source is None:
        return
    with source:
        if handler.command != "HEAD":
            copy_file_body(handler, source, length)
