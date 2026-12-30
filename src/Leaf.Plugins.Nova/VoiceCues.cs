using System.Text.RegularExpressions;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Sounds and deliveries an Agent writes in square brackets on a call, such as <c>[chuckles]</c>. Speech models
/// perform them; a person never sees them. The stored record keeps them, and Nova's projections (export, share,
/// journal, legacy history, a call's initial history) read voice turns through here. The chat's own projection is
/// web/src/lib/voice-cues.ts, with the same rules.
/// </summary>
internal static class VoiceCues
{
    // Code and task-list checkboxes are matched first, so a bracket inside them is never taken for a cue.
    private static readonly Regex Cue = new(
        @"(?<keep>```[\s\S]*?(?:```|\z)|`[^`\r\n]*`|(?m:^)[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\](?=[ \t]))"
        + @"|[ \t]*(?:\[(?=[^\]]*\p{L})[\p{L} '’-]{1,40}\](?!\()[ \t]*)+", RegexOptions.Compiled);

    private static readonly Regex VoicePrompt = new(@"^voice:[^:]+:[^:]+:user$", RegexOptions.Compiled);

    public static string Strip(string text)
    {
        if (!text.Contains('[')) return text;
        var shown = Cue.Replace(text, match =>
        {
            if (match.Groups["keep"].Success) return match.Value;
            var end = match.Index + match.Length;
            if (match.Index == 0 || text[match.Index - 1] == '\n' || end == text.Length
                || text[end] is '\r' or '\n' or '.' or ',' or '!' or '?' or ';' or ':' or '…') return "";
            return match.Value[0] is ' ' or '\t' || match.Value[^1] is ' ' or '\t' ? " " : "";
        });
        return shown == text ? text : shown.TrimStart('\r', '\n');
    }

    /// <summary>
    /// The same records in order, assistant text of voice turns without its cues (copies: the input is untouched).
    /// A voice turn runs from its spoken prompt to the next input of a person. A note or event can join the turn,
    /// so it ends one only after the turn's final.
    /// </summary>
    public static List<SessionMessage> HideInVoiceTurns(IEnumerable<SessionMessage> messages)
    {
        var result = new List<SessionMessage>();
        var voiceUids = new HashSet<string>(StringComparer.Ordinal);
        bool voice = false, settled = false;
        foreach (var message in messages)
        {
            var shown = message;
            if (message is { Role: "user", EventType: "text" })
            {
                if (message.MessageUid is { } prompt && VoicePrompt.IsMatch(prompt)) (voice, settled) = (true, false);
                else if (settled || !IsNote(message)) voice = false;
            }
            else if (message is { Role: "assistant", EventType: "text", Content: { } content })
            {
                if (voice && message.MessageUid is { } uid) voiceUids.Add(uid);
                if (voice || message.MessageUid is { } known && voiceUids.Contains(known))
                {
                    settled |= message.Phase is "final" or "final_answer";
                    if (Strip(content) is var stripped && stripped != content) shown = message.WithContent(stripped);
                }
            }
            result.Add(shown);
        }
        return result;
    }

    private static bool IsNote(SessionMessage message)
        => message.Content?.Contains("<nova-event", StringComparison.Ordinal) == true
            || message.AttachmentsJson?.Contains("\"internalMessage\":true", StringComparison.Ordinal) == true;
}
