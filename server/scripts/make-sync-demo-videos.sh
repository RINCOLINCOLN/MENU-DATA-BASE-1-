#!/usr/bin/env bash
# Regenerate the two DIFFERENT videos used by the sync demo pair.
#
# They must be exactly the same length (20.000 s) — that is the whole point of
# the feature: two TVs, two different animation files, one shared timeline.
# Requires ffmpeg (a static build is fine); the SERVER needs no ffmpeg, it reads
# the duration out of the MP4 header itself (server/lib/mediaDuration.js).
#
#   FFMPEG=/opt/ffmpeg/ffmpeg-7.0.2-amd64-static/ffmpeg \
#     bash server/scripts/make-sync-demo-videos.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/server/uploads/demo"
FF="${FFMPEG:-ffmpeg}"
mkdir -p "$OUT"

common=(-t 20 -c:v libx264 -preset veryfast -crf 30 -pix_fmt yuv420p -movflags +faststart -an -y)

# Left TV: warm amber drift.
"$FF" -hide_banner -loglevel error \
  -f lavfi -i "gradients=size=1280x720:rate=30:c0=0x1a0f08:c1=0xf59e0b:speed=0.03:duration=20" \
  "${common[@]}" "$OUT/sync-left-20s.mp4"

# Right TV: cool teal drift — a different file, the same 20.000 s.
"$FF" -hide_banner -loglevel error \
  -f lavfi -i "gradients=size=1280x720:rate=30:c0=0x061826:c1=0x0ea5b7:speed=0.05:duration=20" \
  "${common[@]}" "$OUT/sync-right-20s.mp4"

echo "wrote:"
ls -l "$OUT"/sync-left-20s.mp4 "$OUT"/sync-right-20s.mp4
