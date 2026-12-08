#!/usr/bin/env python3
"""Create lossless WebM/Opus compatibility copies beside existing Ogg files."""

from audio_compat import AudioCompatibility

EBML_HEADER = b"\x1a\x45\xdf\xa3"
compat = AudioCompatibility("webm", EBML_HEADER, 4, ("copy",), "WebM/Opus")
valid_webm = compat.valid
is_cached = compat.is_cached
build_one = compat.build_one
main = compat.main


if __name__ == "__main__":
    raise SystemExit(main())
