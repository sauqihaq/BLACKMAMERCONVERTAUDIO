#!/bin/sh
set -eu
echo "bot-blackmamermp3 API | yt-dlp $("$YTDLP_PATH" --version)"
"$FFMPEG_PATH" -version >/dev/null
"$FFPROBE_PATH" -version >/dev/null
exec node /app/server.js
