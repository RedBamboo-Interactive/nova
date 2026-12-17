using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Interactive cards (<c>openui-lang</c> fences) in a public share snapshot. For each card in an assistant message
/// the share carries the state its person left it in and immutable copies of the images it shows, so the public
/// page opens the card where they left it without reaching back into Leaf.
/// </summary>
/// <remarks>
/// A card's stored state is addressed by <c>(messageKey, hostBlockKey(source))</c>, the message key being the UI's
/// block id (the turn uid, or <c>uid:segment:N</c> for a later segment of the turn). The UI's segment numbering also
/// depends on ambient events the session snapshot does not carry, so a share matches a card by its turn and block
/// key, and uses the segment it can see only to choose between two stored states of the same card in one turn.
/// </remarks>
internal static class NovaShareCards
{
    public const string Language = "openui-lang";

    /// <summary>Paths that replace private absolute image URLs in a shared card's source.</summary>
    public const string SharedMediaPrefix = "/shared-media/";

    /// <summary>
    /// Port of <c>hostBlockKey</c> in <c>@redbamboo/chat</c> (<c>src/lib/block-key.ts</c>): FNV-1a over the UTF-16
    /// code units of the source with CRLF as LF and surrounding whitespace trimmed as JavaScript trims it.
    /// </summary>
    public static string HostBlockKey(string source)
    {
        var text = JsTrim(source.Replace("\r\n", "\n", StringComparison.Ordinal));
        var hash = 0x811c9dc5u;
        foreach (var unit in text)
        {
            hash ^= unit;
            hash = unchecked(hash * 0x01000193u);
        }
        return hash.ToString("x8");
    }

    // String.prototype.trim: WhiteSpace (tab, VT, FF, space, NBSP, ZWNBSP, Zs) and LineTerminator (LF, CR, LS, PS).
    private static bool IsJsWhitespace(char c)
        => c is '\t' or '\v' or '\f' or ' ' or '\u00A0' or '\uFEFF' or '\n' or '\r' or '\u2028' or '\u2029'
           || char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.SpaceSeparator;

    private static string JsTrim(string value)
    {
        var start = 0;
        var end = value.Length;
        while (start < end && IsJsWhitespace(value[start])) start++;
        while (end > start && IsJsWhitespace(value[end - 1])) end--;
        return value[start..end];
    }

    /// <summary>One card fence: the span of its content lines in the text and its source as the renderer sees it.</summary>
    public sealed record CardFence(int ContentStart, int ContentEnd, int Indent, string Source);

    /// <summary>
    /// The card fences of a markdown text, in order (CommonMark fences at the top level: up to three spaces of
    /// indent, three or more backticks or tildes, closed by a run of the same character at least as long, or by the
    /// end of the text). Fences of other languages are skipped whole, so an example inside one is not a card.
    /// </summary>
    public static IReadOnlyList<CardFence> FindCardFences(string markdown)
    {
        var fences = new List<CardFence>();
        var lines = SplitLines(markdown);
        for (var i = 0; i < lines.Count; i++)
        {
            if (!TryOpen(lines[i].Text, out var indent, out var marker, out var length, out var language)) continue;
            var close = i + 1;
            while (close < lines.Count && !IsClose(lines[close].Text, marker, length)) close++;
            if (language == Language)
            {
                var content = lines.Skip(i + 1).Take(close - i - 1).ToList();
                var start = i + 1 < lines.Count ? lines[i + 1].Start : markdown.Length;
                var end = content.Count > 0 ? content[^1].End : start;
                var source = string.Join("\n", content.Select(line => StripIndent(line.Text, indent)));
                fences.Add(new CardFence(start, end, indent, source));
            }
            i = close;
        }
        return fences;
    }

    private sealed record Line(int Start, int End, string Text);

    private static List<Line> SplitLines(string text)
    {
        var lines = new List<Line>();
        var start = 0;
        while (start <= text.Length)
        {
            var newline = text.IndexOf('\n', start);
            var end = newline < 0 ? text.Length : newline;
            var lineEnd = end > start && text[end - 1] == '\r' ? end - 1 : end;
            lines.Add(new Line(start, lineEnd, text[start..lineEnd]));
            if (newline < 0) break;
            start = newline + 1;
        }
        return lines;
    }

    private static bool TryOpen(string line, out int indent, out char marker, out int length, out string language)
    {
        indent = 0;
        marker = '\0';
        length = 0;
        language = "";
        while (indent < line.Length && line[indent] == ' ') indent++;
        if (indent > 3 || indent >= line.Length || line[indent] is not ('`' or '~')) return false;
        marker = line[indent];
        var at = indent;
        while (at < line.Length && line[at] == marker) at++;
        length = at - indent;
        if (length < 3) return false;
        var info = line[at..].Trim();
        if (marker == '`' && info.Contains('`')) return false;
        language = info.Split((char[]?)null, 2, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.ToLowerInvariant() ?? "";
        return true;
    }

    private static bool IsClose(string line, char marker, int length)
    {
        var at = 0;
        while (at < line.Length && line[at] == ' ') at++;
        if (at > 3) return false;
        var run = at;
        while (run < line.Length && line[run] == marker) run++;
        return run - at >= length && line[run..].Trim().Length == 0;
    }

    private static string StripIndent(string line, int indent)
    {
        var at = 0;
        while (at < indent && at < line.Length && line[at] == ' ') at++;
        return line[at..];
    }

    /// <summary>Where text in a buffer came from: the turn uid and the message key the UI most likely gave it.</summary>
    public sealed record TextRun(int Start, string? TurnUid, string? MessageKey);

    /// <summary>Stored card states by turn and block key.</summary>
    public sealed class StateIndex
    {
        private readonly Dictionary<(string Turn, string Block), List<CardState>> _states = [];

        public StateIndex(IEnumerable<CardState>? states)
        {
            foreach (var state in states ?? [])
            {
                var key = (state.TargetUid, state.BlockKey);
                if (!_states.TryGetValue(key, out var list)) _states[key] = list = [];
                list.Add(state);
            }
        }

        public bool IsEmpty => _states.Count == 0;

        /// <summary>
        /// The stored state of a card: its exact message key's when present, else the only one in its turn, else
        /// the one whose segment is nearest to where the share sees it.
        /// </summary>
        public CardState? Find(string? turnUid, string? messageKey, string blockKey)
        {
            if (turnUid is null || !_states.TryGetValue((turnUid, blockKey), out var candidates)) return null;
            if (messageKey is not null && candidates.FirstOrDefault(c => c.MessageKey == messageKey) is { } exact) return exact;
            if (candidates.Count == 1) return candidates[0];
            var segment = Segment(messageKey);
            return candidates.OrderBy(c => Math.Abs(Segment(c.MessageKey) - segment)).ThenBy(c => Segment(c.MessageKey)).First();
        }

        private static int Segment(string? messageKey)
        {
            const string marker = ":segment:";
            var at = messageKey?.LastIndexOf(marker, StringComparison.Ordinal) ?? -1;
            return at >= 0 && int.TryParse(messageKey![(at + marker.Length)..], out var n) ? n : 0;
        }
    }

    /// <summary>Reads image bytes for the share; null when the image cannot be copied.</summary>
    public delegate Task<ShareableImage?> ImageReader(string assetId, CancellationToken ct);

    /// <summary>
    /// The text with every card's private image URLs replaced by share paths, and one <see cref="ShareableCard"/> per
    /// card fence in order: its key in the shared text, its stored state, and copies of its Leaf images.
    /// </summary>
    public static async Task<(string Text, List<ShareableCard> Cards)> ProjectAsync(
        string text, IReadOnlyList<TextRun> runs, StateIndex states, ImageReader readImage, CancellationToken ct)
    {
        var fences = FindCardFences(text);
        if (fences.Count == 0) return (text, []);

        var cards = new List<ShareableCard>(fences.Count);
        var rewritten = new StringBuilder(text.Length);
        var copied = 0;
        var media = new SharedMedia(readImage);
        foreach (var fence in fences)
        {
            var run = runs.LastOrDefault(r => r.Start <= fence.ContentStart) ?? runs.FirstOrDefault();
            var stored = states.Find(run?.TurnUid, run?.MessageKey, HostBlockKey(fence.Source));
            var (source, images) = await media.ProjectSourceAsync(fence.Source, ct);
            if (!ReferenceEquals(source, fence.Source))
            {
                rewritten.Append(text, copied, fence.ContentStart - copied);
                var indent = new string(' ', fence.Indent);
                rewritten.Append(string.Join("\n", source.Split('\n').Select(line => indent + line)));
                copied = fence.ContentEnd;
            }
            cards.Add(new ShareableCard
            {
                BlockKey = HostBlockKey(source),
                State = stored?.State.DeepClone().AsObject(),
                Images = images.Count > 0 ? images : null,
            });
        }
        if (copied == 0) return (text, cards);
        rewritten.Append(text, copied, text.Length - copied);
        return (rewritten.ToString(), cards);
    }

    /// <summary>Copies of the images cards show, numbered across one projection.</summary>
    private sealed class SharedMedia(ImageReader readImage)
    {
        private readonly Dictionary<string, ShareableImage?> _assets = new(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _sharedPaths = new(StringComparer.Ordinal);

        /// <summary>
        /// The card's source with private absolute URLs replaced by share paths (the source itself is published),
        /// and the image bytes the card needs under the paths its shared source uses. Leaf asset paths stay as
        /// written: they are not secret, and keeping them keeps the card's key.
        /// </summary>
        public async Task<(string Source, List<ShareableCardImage> Images)> ProjectSourceAsync(string source, CancellationToken ct)
        {
            var images = new List<ShareableCardImage>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var output = new StringBuilder(source.Length);
            var changed = false;
            var copied = 0;
            foreach (var literal in StringLiterals(source))
            {
                var value = literal.Value.Trim();
                string? sharedPath = null;
                string? assetId;
                if (AssetIdFromPath(value) is { } relativeAsset)
                {
                    assetId = relativeAsset;
                    sharedPath = value;
                }
                else if (Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https" && IsPrivateHost(uri))
                {
                    // Never publish a loopback or private-network URL: point the card at a share path instead.
                    assetId = uri.IsLoopback && uri.Port == 18804 ? AssetIdFromPath(uri.AbsolutePath) : null;
                    if (!_sharedPaths.TryGetValue(value, out var replacement))
                        _sharedPaths[value] = replacement = $"{SharedMediaPrefix}{_sharedPaths.Count}";
                    output.Append(source, copied, literal.Start - copied).Append('"').Append(replacement).Append('"');
                    copied = literal.End;
                    changed = true;
                    sharedPath = replacement;
                }
                else continue;

                if (assetId is null || !seen.Add(sharedPath)) continue;
                if (await ReadAsync(assetId, ct) is { } image)
                    images.Add(new ShareableCardImage { Src = sharedPath, Base64 = image.Base64, MediaType = image.MediaType });
            }
            if (!changed) return (source, images);
            output.Append(source, copied, source.Length - copied);
            return (output.ToString(), images);
        }

        private async Task<ShareableImage?> ReadAsync(string assetId, CancellationToken ct)
        {
            if (!_assets.TryGetValue(assetId, out var image))
                _assets[assetId] = image = await readImage(assetId, ct);
            return image;
        }
    }

    private sealed record Literal(int Start, int End, string Value);

    /// <summary>The double-quoted string literals of an openui-lang program, with their spans and values.</summary>
    private static IEnumerable<Literal> StringLiterals(string source)
    {
        var i = 0;
        while (i < source.Length)
        {
            if (source[i] != '"') { i++; continue; }
            var start = i++;
            while (i < source.Length && source[i] != '"' && source[i] != '\n')
                i += source[i] == '\\' ? 2 : 1;
            if (i >= source.Length || source[i] != '"') yield break;
            var end = ++i;
            string value;
            try { value = JsonSerializer.Deserialize<string>(source[start..end]) ?? ""; }
            catch (JsonException) { value = source[(start + 1)..(end - 1)]; }
            yield return new Literal(start, end, value);
        }
    }

    /// <summary>The asset id of a RedLeaf asset path (<c>/api/assets/{id}</c>), or null.</summary>
    internal static string? AssetIdFromPath(string? path)
    {
        const string prefix = "/api/assets/";
        if (string.IsNullOrWhiteSpace(path) || !path.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var id = path[prefix.Length..];
        return id.Length > 0 && !id.Contains('/') && !id.Contains('?') && !id.Contains('#') && !id.Contains('\\') ? id : null;
    }

    /// <summary>Loopback, link-local, private-network and local-only names: never reachable from a public page.</summary>
    internal static bool IsPrivateHost(Uri uri)
    {
        if (uri.IsLoopback) return true;
        var host = uri.IdnHost.TrimEnd('.');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".local", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".internal", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".lan", StringComparison.OrdinalIgnoreCase)
            || !host.Contains('.') && uri.HostNameType == UriHostNameType.Dns)
            return true;
        if (!IPAddress.TryParse(host.Trim('[', ']'), out var address)) return false;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.AddressFamily == AddressFamily.InterNetworkV6)
            return address.IsIPv6LinkLocal || address.IsIPv6SiteLocal || address.IsIPv6UniqueLocal || address.Equals(IPAddress.IPv6Any);
        var b = address.GetAddressBytes();
        return b[0] is 0 or 10 or 127 || (b[0] == 169 && b[1] == 254) || (b[0] == 172 && b[1] is >= 16 and <= 31)
            || (b[0] == 192 && b[1] == 168) || (b[0] == 100 && b[1] is >= 64 and <= 127);
    }
}
