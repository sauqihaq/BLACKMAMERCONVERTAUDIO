using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using YoutubeExplode;
using YoutubeExplode.Exceptions;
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
var stage = "metadata";
try
{
    var video = await client.Videos.GetAsync(id, token);
    string? filepath = null;
    if (downloading)
    {
        stage = "manifest";
        var manifest = await client.Videos.Streams.GetManifestAsync(id, token);
        var track = manifest.GetAudioOnlyStreams().GetWithHighestBitrate();
        if (track is null)
            return Failure("NO_AUDIO");
        if (track.Size.Bytes > 250L * 1024 * 1024)
            return Failure("TOO_LARGE");

        stage = "transfer";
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
    // Only emit known categories. Exceptions can contain URLs or response bodies.
    if (handler.Blocked is { } reason) return Failure(reason);
    return Failure(e switch
    {
        RequestLimitExceededException => "RATE_LIMIT",
        OperationCanceledException => "TIMEOUT",
        HttpRequestException { HttpRequestError: HttpRequestError.NameResolutionError } => "DNS",
        HttpRequestException { HttpRequestError: HttpRequestError.SecureConnectionError } => "TLS",
        HttpRequestException { StatusCode: not null } => "HTTP",
        HttpRequestException => "NETWORK",
        _ when e.Message.Contains("sign in", StringComparison.OrdinalIgnoreCase) ||
               e.Message.Contains("not a bot", StringComparison.OrdinalIgnoreCase) => "VERIFICATION",
        VideoRequiresPurchaseException => "RESTRICTED",
        VideoUnavailableException => "VIDEO_UNAVAILABLE",
        VideoUnplayableException => "UNPLAYABLE",
        YoutubeExplodeException when e.Message.Contains("watch page", StringComparison.OrdinalIgnoreCase) => "WATCH_PAGE",
        YoutubeExplodeException when e.Message.Contains("Failed to extract", StringComparison.OrdinalIgnoreCase) => "FIELDS",
        JsonException or FormatException => "PARSE",
        YoutubeExplodeException => "EXTRACTOR",
        IOException or UnauthorizedAccessException => "IO",
        _ => "RUNTIME"
    });
}

int Failure(string code) => Fail($"YTERR {stage} {code} {handler.LastStatus}");

static int Fail(string code)
{
    Console.Error.WriteLine(code);
    return 1;
}

sealed class SourceHandler : DelegatingHandler
{
    public string? Blocked { get; private set; }
    public int LastStatus { get; private set; }
    // The watch page can require sign-in even when the HTTP response is 200.
    // Detect the player status before the library turns it into missing fields.
    private static readonly Regex LoginStatus = new(
        @"""playabilityStatus""\s*:\s*\{\s*""status""\s*:\s*""LOGIN_REQUIRED""",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    public SourceHandler() : base(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All }) { }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        if (Blocked != null)
            throw new InvalidOperationException("Source declined request");
        LastStatus = 0;
        var response = await base.SendAsync(request, token);
        LastStatus = (int)response.StatusCode;
        try
        {
            Blocked = response.StatusCode switch
            {
                HttpStatusCode.TooManyRequests => "RATE_LIMIT",
                HttpStatusCode.Forbidden => "FORBIDDEN",
                HttpStatusCode.Unauthorized => "VERIFICATION",
                _ => null
            };
            if (response.StatusCode == HttpStatusCode.OK &&
                request.RequestUri?.AbsolutePath is "/watch" or "/youtubei/v1/player" &&
                LoginStatus.IsMatch(await response.Content.ReadAsStringAsync(token)))
                Blocked = "VERIFICATION";
            if (Blocked != null)
                throw new InvalidOperationException("Source declined request");
            return response;
        }
        catch
        {
            response.Dispose();
            throw;
        }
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
