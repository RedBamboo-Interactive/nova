"""Kinds of work: a fixed, universal taxonomy and a transparent keyword classifier.

Every card uses the same six kinds, in the same order and colours. The classifier is a first
pass; the Agent reviews what it leaves unsorted (`kinds.json` overrides by discussion id).
"""
import re

KINDS = [  # id, English, French, Phosphor icon
    ("code", "Code & building", "Code et construction", "code"),
    ("games", "Games", "Jeux", "game-controller"),
    ("create", "Images & music", "Images et musique", "palette"),
    ("stories", "Stories & roleplay", "Histoires et jeux de rôle", "book-open-text"),
    ("life", "Everyday life", "Vie quotidienne", "house-line"),
    ("learn", "Questions & learning", "Questions et apprentissage", "lightbulb"),
]

_RULES = {
    "stories": r"roleplay|role-play|\brp\b|story|stories|storyboard|campaign|\bgm\b|game master|fantasy|character arc|scene|"
               r"narrat|fiction|lore|dungeon|tavern|jeu de rôle|histoire|personnage|serein|songes",
    "games": r"\bgames?\b|gaming|video ?game|steam|slay the spire|blue prince|zero company|trine|\bmods?\b|lichess|chess|"
             r"elden|baldur|zelda|playthrough|\bplay(ing)?\b|co-op|coop|boss|speedrun|gdq|ravenswatch|conan|jeu vidéo|\bjeux?\b",
    "create": r"\bimages?\b|portrait|outfit|sprite|\bart\b|artwork|wallpaper|music|song|playlist|\bvideo\b|render(ing)? of|"
              r"photo|mockup|illustrat|avatar|logo|icon|draw|paint|comfy|flux|qwen|suno|tenue|musique|dessin",
    "life": r"\blive\b|morning|evening|night|check-in|daily|cat|tinder|titan|vet|food|dinner|lunch|grocer|coaching|health|"
            r"sleep|tax|apartment|flat|home|german|deutsch|travel|train|shopping|gift|christmas|tree|birthday|doctor|"
            r"weather|mail|bank|money|budget|passport|greeting|hello|bonjour|coucou|chat\b|matin|soir|chat avec|courses|santé",
    "code": r"\bcode\b|coding|repo|refactor|\bbugs?\b|\bfix|api|plugin|extension|deploy|build|migrat|\bnode|server|vps|"
            r"redleaf|redcompute|redmatter|leaf\b|nova\b|skill|workflow|automation|\bgit\b|worktree|\btests?\b|initiative|"
            r"audit|nightly|release|database|\bdb\b|endpoint|schema|engine|shader|webgpu|render(er|ing)\b|ui\b|ux\b|"
            r"workstream|provider|session|install|backup|storage|performance|latency|crash|error|docker|linux|windows|"
            r"heartbeat|discord bot|bridge|sdk|typescript|python|rust|c#|\.net|unity|unreal|godot|prototype",
    "learn": r"explain|definition|\bvs\.?\b|versus|difference between|\blearn|research|history of|meaning of|"
             r"quiz|\bstudy|science|physics|\bmath|philosoph|economics|what is a|how does|"
             r"qu'est-ce que|c'est quoi|explique|apprendre",
}
_ORDER = ["stories", "games", "create", "code", "life", "learn"]  # first match wins; stories before games etc.
_COMPILED = {k: re.compile(v, re.I) for k, v in _RULES.items()}


def classify(title: str | None, dtype: str | None = None) -> str | None:
    if dtype in ("roleplay", "roleplay-gm"):
        return "stories"
    if dtype == "live":
        return "life"  # the daily companion thread is everyday life by design
    t = title or ""
    for k in _ORDER:
        if _COMPILED[k].search(t):
            return k
    return None


def classify_text(text: str) -> str | None:
    """Best kind for one message by number of distinct cues; None when nothing speaks."""
    best, best_n = None, 0
    for k in _ORDER:
        n = len(set(m.group(0).lower() for m in _COMPILED[k].finditer(text or "")))
        if n > best_n:
            best, best_n = k, n
    return best
