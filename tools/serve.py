#!/usr/bin/env python3
"""本地预览构建好的静态站点（带 Range，音源可以拖动进度条）。

    python3 tools/serve.py                 # 预览 ./site
    python3 tools/serve.py site --port 8080

生产环境用 nginx 就够了，这个脚本只是本机预览 / 临时给别人看时用。
"""
from __future__ import annotations

import argparse
import functools
import re
import sys
from http.server import SimpleHTTPRequestHandler
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

sys.path.insert(0, str(REPO / "jubeat_viewer" / "player"))
from media import (  # noqa: E402
    BoundedHTTPServer, accepts_encoding, copy_file_body, parse_range, prepare_file_response, text_brotli_asset,
)

TEXT_SUFFIXES = {".html", ".js", ".css", ".json", ".svg"}


class RangeHandler(SimpleHTTPRequestHandler):
    """在标准静态文件服务上加 HTTP/1.1 + Range + 合理的缓存头。"""

    protocol_version = "HTTP/1.1"

    def end_headers(self) -> None:
        path = self.path.split("?", 1)[0].lower()
        if path.endswith((".ogg", ".mp3", ".wav", ".jpg", ".jpeg", ".png", ".webp", ".gif")):
            self.send_header("Cache-Control", "public, max-age=3600")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def guess_type(self, path):
        ctype = super().guess_type(path)
        if Path(path).suffix.lower() in TEXT_SUFFIXES and "charset" not in str(ctype):
            ctype = f"{ctype}; charset=utf-8" if ctype else "text/plain; charset=utf-8"
        return ctype

    def list_directory(self, path):
        self.send_error(404, "File not found")
        return None

    def send_head(self):
        """支持 Range 的 send_head：标准库只认 200，这里补 206。"""
        path = Path(self.translate_path(self.path)).absolute()
        lexical_root = Path(self.directory).absolute()
        root = lexical_root.resolve()
        # Validate the selected index as well: a directory's index may be a symlink.
        if path.is_dir():
            path = next((path / name for name in ('index.html', 'index.htm') if (path / name).is_file()), path)
        resolved = path.resolve()
        relative = path.relative_to(lexical_root)
        if not resolved.is_relative_to(root) or any(part.startswith('.') for part in relative.parts):
            self.send_error(404, "File not found")
            return None
        if path.is_dir():
            return super().send_head()
        if not path.is_file():
            self.send_error(404, "File not found")
            return None

        headers = {}
        palette = relative.parts[0] == "markers" and re.search(r"\.[a-f0-9]{20}\.bin$", path.name)
        if palette or text_brotli_asset(relative.as_posix()):
            headers["Vary"] = "Accept-Encoding"
            if not self.headers.get("Range") and accepts_encoding(self.headers.get("Accept-Encoding", ""), "br"):
                encoded = resolved.with_name(resolved.name + ".br").resolve()
                if encoded.is_relative_to(root) and encoded.is_file():
                    resolved = encoded
                    headers["Content-Encoding"] = "br"
        try:
            source = open(resolved, "rb")
        except OSError:
            self.send_error(404, "File not found")
            return None
        stream, self._response_length = prepare_file_response(
            self, source, self.guess_type(str(path)), headers)
        return stream

    def copyfile(self, source, outputfile) -> None:
        copy_file_body(self, source, self._response_length)

    def log_message(self, fmt: str, *args) -> None:
        if len(args) > 1 and str(args[1]).startswith(("2", "3")) and args[0].startswith("GET"):
            return  # 静态资源太吵，只记异常
        super().log_message(fmt, *args)


def main(default_port=8000) -> int:
    ap = argparse.ArgumentParser(description="预览静态站点")
    ap.add_argument("root", nargs="?", default=str(REPO / "site"))
    ap.add_argument("--port", type=int, default=default_port)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    root = Path(args.root).expanduser().resolve()
    if not (root / "index.html").is_file():
        print(f"{root} 里没有 index.html：先跑 python3 tools/build_site.py", file=sys.stderr)
        return 1
    handler = functools.partial(RangeHandler, directory=str(root))
    httpd = BoundedHTTPServer((args.host, args.port), handler)
    print(f"静态站点 → http://{args.host}:{args.port}/   （{root}）")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
