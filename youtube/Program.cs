using System.Net;
using System.Text;
using System.Text.Json;
using YoutubeExplode;
using YoutubeExplode.Videos;
using YoutubeExplode.Videos.Streams;

// One process per request. Only a validated video ID enters this helper.
// Stdout carries one JSON record. Stderr carries progress or a fixed failure code.
Console.OutputEncoding = Encoding.UTF8;
if (args is ["--version"])
{
    Console.WriteLine($"YoutubeExplode {typeof(YoutubeClient).Assembly.GetName().Version}");
    return 0;
}
if (args.Length is not (1 or 2) || VideoId.TryParse(args[0]) is not { } id || args[0] != id.Value)
    return Fail("INVALID_VIDEO");

var downloading = args.Length == 2;
using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(downloading ? 460 : 40));
var token = deadline.Token;
using var handler = new SourceHandler();
using var http = new HttpClient(handler);
using var client = new YoutubeClient(http);
try
{
    var video = await client.Videos.GetAsync(id, token);
    string? filepath = null;
    if (downloading)
    {
        var manifest = await client.Videos.Streams.GetManifestAsync(id, token);
        var track = manifest.GetAudioOnlyStreams().GetWithHighestBitrate();
        if (track is null)
            return Fail("NO_AUDIO");
        if (track.Size.Bytes > 250L * 1024 * 1024)
            return Fail("TOO_LARGE");

        filepath = Path.Combine(args[1], "source.media");
        await client.Videos.Streams.DownloadAsync(track, filepath, new TransferProgress(), token);
    }

    Console.WriteLine(JsonSerializer.Serialize(new
    {
        title = video.Title,
        uploader = video.Author.ChannelTitle,
        duration = video.Duration?.TotalSeconds,
        thumbnail = video.Thumbnails.FirstOrDefault()?.Url,
        filepath
    }));
    return 0;
}
catch (Exception e)
{
    // Never forward response bodies, media URLs or account information to the UI.
    if (handler.Blocked == HttpStatusCode.TooManyRequests)
        return Fail("HTTP 429");
    if (handler.Blocked == HttpStatusCode.Forbidden)
        return Fail("HTTP 403");
    if (handler.Blocked == HttpStatusCode.Unauthorized ||
        e.Message.Contains("sign in", StringComparison.OrdinalIgnoreCase) ||
        e.Message.Contains("not a bot", StringComparison.OrdinalIgnoreCase))
        return Fail("LOGIN REQUIRED");
    if (e is OperationCanceledException)
        return Fail("TIMED OUT");
    return Fail("UNAVAILABLE");
}

static int Fail(string code)
{
    Console.Error.WriteLine(code);
    return 1;
}

sealed class SourceHandler : DelegatingHandler
{
    public HttpStatusCode? Blocked { get; private set; }

    public SourceHandler() : base(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All }) { }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        if (Blocked.HasValue)
            throw new InvalidOperationException("Source declined request");
        var response = await base.SendAsync(request, token);
        if (response.StatusCode is HttpStatusCode.TooManyRequests or HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized)
        {
            Blocked = response.StatusCode;
            response.Dispose();
            throw new InvalidOperationException("Source declined request");
        }
        return response;
    }
}

sealed class TransferProgress : IProgress<double>
{
    private int last = -1;
    public void Report(double value)
    {
        var percent = Math.Clamp((int)(value * 100), 0, 100);
        if (percent <= last) return;
        last = percent;
        Console.Error.WriteLine($"[download] {percent}%");
    }
}
