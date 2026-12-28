FROM mcr.microsoft.com/dotnet/sdk:10.0 AS youtube-build
WORKDIR /src
COPY youtube/YouTubeSource.csproj youtube/packages.lock.json ./
RUN dotnet restore --locked-mode
COPY youtube/Program.cs ./
RUN dotnet publish -c Release -r linux-x64 --self-contained true --no-restore -o /out

FROM node:22-bookworm-slim
# FFmpeg processes all inputs. yt-dlp is retained for non-YouTube sources.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates libicu72 libssl3 libgssapi-krb5-2 zlib1g \
 && pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]" \
 && rm -rf /var/lib/apt/lists/*

COPY --from=youtube-build /out /opt/youtube
RUN /opt/youtube/YouTubeSource --version
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN chmod +x /app/docker-start.sh

ENV NODE_ENV=production \
    YOUTUBE_SOURCE_PATH=/opt/youtube/YouTubeSource \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

EXPOSE 3000
CMD ["/app/docker-start.sh"]
