"""Generate browser compatibility copies beside the original Ogg audio."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

MIN_FREE_BYTES = 1024**3


class AudioCompatibility:
    def __init__(self, container, header, minimum_length, codec_args, output_label,
                 disk_label="compatibility", profile=None):
        self.container = container
        self.suffix = "." + container
        self.header = header
        self.minimum_length = minimum_length
        self.codec_args = codec_args
        self.output_label = output_label
        self.disk_label = disk_label
        self.profile = profile

    def valid(self, path: Path) -> bool:
        if not path.is_file() or path.stat().st_size < self.minimum_length:
            return False
        with path.open("rb") as handle:
            if handle.read(len(self.header)) != self.header:
                return False
        probe = subprocess.run(
            [
                "ffprobe", "-v", "error", "-select_streams", "a:0",
                "-show_entries", "stream=codec_name:format=format_name",
                "-of", "json", str(path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if probe.returncode:
            return False
        try:
            data = json.loads(probe.stdout)
            streams = data.get("streams") or []
            formats = (data.get("format") or {}).get("format_name", "")
            return bool(streams) and streams[0].get("codec_name") == "opus" and self.container in formats
        except (ValueError, TypeError):
            return False


    def is_cached(self, source: Path) -> bool:
        destination = source.with_suffix(self.suffix)
        return (
            destination.is_file()
            and destination.stat().st_mtime_ns >= source.stat().st_mtime_ns
            and self.valid(destination)
        )


    def build_one(self, source: Path, *, check_cache: bool = True) -> tuple[Path, str]:
        destination = source.with_suffix(self.suffix)
        stat = source.stat()
        if check_cache and self.is_cached(source):
            return destination, "cached"

        fd, temporary_name = tempfile.mkstemp(
            prefix=f".{destination.stem}-", suffix=self.suffix + ".tmp", dir=destination.parent
        )
        os.close(fd)
        temporary = Path(temporary_name)
        try:
            result = subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                    "-i", str(source), "-map", "0:a:0", "-c:a", *self.codec_args,
                    "-map_metadata", "-1", "-f", self.container, str(temporary),
                ],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if result.returncode:
                raise RuntimeError(result.stderr.strip()[-500:] or "ffmpeg failed")
            if not self.valid(temporary):
                raise RuntimeError(f"output is not {self.output_label}")
            os.chmod(temporary, 0o644)
            try:
                os.chown(temporary, stat.st_uid, stat.st_gid)
            except PermissionError:
                pass
            os.replace(temporary, destination)
            return destination, "built"
        finally:
            temporary.unlink(missing_ok=True)


    def main(self) -> int:
        parser = argparse.ArgumentParser()
        parser.add_argument("--root", type=Path, default=Path("/www/wwwroot/ub.thregren.world/songs"))
        parser.add_argument("--jobs", type=int, default=4)
        parser.add_argument("--dry-run", action="store_true")
        args = parser.parse_args()

        for executable in ("ffmpeg", "ffprobe"):
            if not shutil.which(executable):
                parser.error(f"{executable} is required")
        root = args.root.resolve()
        sources = sorted(path for path in root.rglob("*.ogg") if path.is_file())
        if not sources:
            parser.error(f"no .ogg files under {root}")

        pending = [path for path in sources if not self.is_cached(path)]
        required = sum(path.stat().st_size for path in pending)
        free = shutil.disk_usage(root).free
        if args.dry_run:
            print(json.dumps({
                "sources": len(sources),
                "cached": len(sources) - len(pending),
                "pending": len(pending),
                "source_bytes": required,
                "required_bytes": required + MIN_FREE_BYTES if pending else 0,
                "free_bytes": free,
                "workers": max(1, args.jobs),
                **({"profile": self.profile} if self.profile else {}),
            }, ensure_ascii=False, indent=2))
            return 0
        if pending and free < required + MIN_FREE_BYTES:
            parser.error(f"not enough free space for {self.disk_label} copies plus 1 GiB reserve")

        failures: list[tuple[str, str]] = []
        counts = {"cached": len(sources) - len(pending), "built": 0}
        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
            futures = {pool.submit(self.build_one, source, check_cache=False): source for source in pending}
            for done, future in enumerate(as_completed(futures), counts["cached"] + 1):
                source = futures[future]
                try:
                    _, status = future.result()
                    counts[status] += 1
                except Exception as error:
                    failures.append((str(source.relative_to(root)), str(error)))
                if done % 100 == 0 or done == len(sources):
                    print(
                        f"progress {done}/{len(sources)} built={counts['built']} "
                        f"cached={counts['cached']} failed={len(failures)}",
                        flush=True,
                    )
        result = {
            "sources": len(sources),
            **counts,
            "failed": len(failures),
            "failures": failures[:20],
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1 if failures else 0
