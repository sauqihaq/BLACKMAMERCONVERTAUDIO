#!/bin/sh
set -eu
"$YOUTUBE_SOURCE_PATH" --version
exec node /app/server.js
