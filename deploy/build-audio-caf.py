#!/usr/bin/env python3
"""Create CBR Opus-in-CAF compatibility copies for legacy Safari."""

from audio_compat import AudioCompatibility

compat = AudioCompatibility(
    "caf", b"caff", 8,
    ("libopus", "-b:a", "80k", "-vbr", "off", "-compression_level", "0",
     "-frame_duration", "60", "-application", "audio"),
    "Opus-in-CAF", disk_label="CAF", profile="caf/opus/80k/cbr/60ms",
)
valid_caf = compat.valid
is_cached = compat.is_cached
build_one = compat.build_one
main = compat.main


if __name__ == "__main__":
    raise SystemExit(main())
