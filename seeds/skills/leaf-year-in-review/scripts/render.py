#!/usr/bin/env python3
"""Render story.json to one shareable PNG (1080×1350, 4:5, @2x) and its HTML.

Images (avatars, the reviewed ribbon pictures) are fetched server-side with the execution token and
inlined as small data URIs, so the browser never sees a token. Fonts are Leaf's own type
system (Lora, Inter, JetBrains Mono), cached once from the public fontsource CDN; without
network the system fallbacks render instead.

    python render.py story.json out.png [--theme dark|light] [--brand "#RRGGBB"]

One template for every person, drawn in Leaf's Cozy appearance: frosted-glass cards over the
person's own wallpaper, in two glass panels and no more. The top panel: who, four big safe
pictures reviewed by the Agent, the year and first day, the persona, five stats. The bottom
panel: three thin rings with their breakdown typeset inside (kinds of work, favourite Agents,
favourite harnesses), the timeline with its small facts, the footer. Structure comes from spacing and a few hairlines, never nested cards.
Values change, the structure does not.
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import html
import io
import json
import os
import pathlib
import urllib.request

BASE = os.environ.get("REDLEAF_URL", "http://127.0.0.1:18804").rstrip("/")
# The execution token only ever goes to loopback RedLeaf; public fonts and icons get no token.
LOOPBACK = BASE.startswith(("http://127.0.0.1", "http://localhost", "http://[::1]"))
TOKEN = os.environ.get("REDLEAF_EXECUTION_TOKEN", "")
CACHE = pathlib.Path(os.environ.get("REDLEAF_SCRATCH_DIR") or pathlib.Path.home() / ".cache") / "leaf-yir-fonts"
FONTS = {
    "Lora": ["lora:vf@latest/latin-wght-normal.woff2", "lora:vf@latest/latin-wght-italic.woff2"],
    "Inter": ["inter:vf@latest/latin-wght-normal.woff2"],
    "JetBrains Mono": ["jetbrains-mono:vf@latest/latin-wght-normal.woff2"],
}

# Cozy, Leaf's shell appearance (@redbamboo/ui tokens.css, "Cozy layer"): frosted-glass cards
# over the person's wallpaper, 12px gaps, 24px margin, 20px cards, 16px header, a hairline at 10%
# contrast and deep soft shadows. Colours are the shared tokens, never invented ones.
DOMAIN = {"foundation": "#4A9D5B", "technology": "#5B8BC4", "life": "#C9944A",
          "imagination": "#7C4DFF", "presence": "#C74B7A", "teal": "#26A69A"}
# One fixed colour per kind of work, from the shared domain language, the same on every card.
KIND_COLOURS = [DOMAIN["technology"], DOMAIN["teal"], DOMAIN["imagination"], DOMAIN["presence"],
                DOMAIN["life"], DOMAIN["foundation"]]
# Who is who on the rings. Harnesses wear their own brand colour (the Provider entity's `color`,
# collected with the facts; these are the fallbacks). Nova is magenta, Leaf's own apps are Leaf
# green, an Agent with its own `color` keeps it, and every other Agent gets a distinct colour
# chosen by its name, so the same Agent looks the same on every card.
NOVA = "#D6338A"
HARNESS_COLOURS = {"claudecode": "#D97757", "codex": "#10A37F", "opencode": "#F2EFE7",
                   "geminicli": "#3186FF", "antigravity": "#3186FF"}
AGENT_PALETTE = ["#5B8BC4", "#E0893A", "#7C4DFF", "#26A69A", "#E3B23C", "#4FB6E8", "#9C7BD0", "#7FB069"]
COZY = {
    "dark": dict(bg="#262830", ink="#D0D1D6", strong="#FFFFFF", soft="#A2A3A9", faint="#6B6F77", contrast=(255, 255, 255),
                 glass="rgb(38 40 48 / .62)", filter="blur(26px) saturate(1.4) brightness(.6)",
                 shadow="0 30px 70px -28px rgb(0 0 0 / .65)", header_shadow="0 18px 50px -24px rgb(0 0 0 / .6)",
                 backdrop_base="#15161b", dark=True),
    "light": dict(bg="#FAFBFC", ink="#1F2328", strong="#111827", soft="#656D76", faint="#8B949E", contrast=(0, 0, 0),
                  glass="rgb(250 251 252 / .82)", filter="blur(26px) saturate(1.6)",
                  shadow="0 30px 70px -30px rgb(31 35 40 / .35)", header_shadow="0 18px 50px -26px rgb(31 35 40 / .3)",
                  backdrop_base="#e9ebef", dark=False),
}
THEMES = COZY  # kept for callers that list the choices


def hex_rgb(h: str):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def cozy_theme(mode: str, brand: str) -> dict:
    t = dict(COZY[mode])
    br, c = hex_rgb(brand), t["contrast"]
    rgba = lambda rgb, a: f"rgb({rgb[0]} {rgb[1]} {rgb[2]} / {a})"
    t.update(brand=brand, accent=brand, accent2=brand, kinds=KIND_COLOURS,
             line=rgba(c, .10), tint=rgba(c, .05), track=rgba(c, .08),
             cells=[rgba(c, .07), rgba(br, .30), rgba(br, .52), rgba(br, .76), brand],
             brand_soft=rgba(br, .16), rgba=rgba)
    return t


KIND_ORDER = ["code", "games", "create", "stories", "life", "learn"]


def icon(name: str, size: int) -> str:
    """A Phosphor (bold) icon, Leaf's own icon set, cached; empty when offline."""
    CACHE.mkdir(parents=True, exist_ok=True)
    p = CACHE / f"ph-{name}-bold.svg"
    if not p.exists():
        raw = fetch(f"https://cdn.jsdelivr.net/npm/@phosphor-icons/core@2/assets/bold/{name}-bold.svg")
        if raw and raw.lstrip().startswith(b"<svg"):
            p.write_bytes(raw)
    if not p.exists():
        return ""
    svg = p.read_text(encoding="utf-8")
    return svg.replace("<svg ", f'<svg width="{size}" height="{size}" ', 1)


def fetch(url: str) -> bytes | None:
    try:
        headers = {"User-Agent": "leaf-year-in-review"}
        if url.startswith("/"):
            url = BASE + url
        if url.startswith(BASE + "/") and LOOPBACK and TOKEN:
            headers["Authorization"] = "Bearer " + TOKEN
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as r:
            return r.read()
    except Exception:
        return None


def data_uri(url: str | None, px: int, square=True) -> str | None:
    """Fetch an image (with the token only on loopback) and inline it. With Pillow it is cropped
    and shrunk to a JPEG; without Pillow the original bytes are inlined and CSS does the fitting."""
    if not url:
        return None
    if not url.startswith(("http", "/")):
        url = "/api/assets/" + url
    raw = fetch(url)
    if not raw:
        return None
    try:
        from PIL import Image
    except ImportError:
        mime = ("image/png" if raw[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg" if raw[:2] == b"\xff\xd8"
                else "image/webp" if raw[8:12] == b"WEBP" else "image/gif" if raw[:3] == b"GIF" else None)
        return f"data:{mime};base64," + base64.b64encode(raw).decode() if mime else None
    try:
        im = Image.open(io.BytesIO(raw)).convert("RGB")
        if square:
            w, h = im.size
            s = min(w, h)
            top = 0 if h > w else (h - s) // 2   # portraits keep the face: crop from the top
            im = im.crop(((w - s) // 2, top, (w - s) // 2 + s, top + s))
        im.thumbnail((px, px))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=86)
        return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:
        return None


def font_css() -> str:
    CACHE.mkdir(parents=True, exist_ok=True)
    out = []
    for fam, files in FONTS.items():
        for f in files:
            p = CACHE / f.replace(":", "_").replace("/", "_").replace("@", "_")
            if not p.exists():
                raw = fetch("https://cdn.jsdelivr.net/fontsource/fonts/" + f)
                if raw:
                    p.write_bytes(raw)
            if p.exists():
                style = "italic" if "italic" in f else "normal"
                b64 = base64.b64encode(p.read_bytes()).decode()
                out.append(f"@font-face{{font-family:'{fam}';font-style:{style};font-weight:100 900;"
                           f"src:url(data:font/woff2;base64,{b64}) format('woff2');}}")
    return "\n".join(out)


def esc(s) -> str:
    return html.escape(str(s or ""))


def calendar_svg(daily: dict, th: dict, lang: str, width=936, max_h=24) -> str:
    """GitHub-style weeks × weekdays, starting at the first active month (no empty months)."""
    if not daily:
        return ""
    days = sorted(dt.date.fromisoformat(d) for d in daily)
    start = days[0].replace(day=1)
    start -= dt.timedelta(days=start.weekday())  # Monday column start
    end = days[-1]
    weeks = (end - start).days // 7 + 1
    gap = 3.5
    if weeks < 30:  # a short year gets bigger square cells, not stretched bricks
        max_h = min(26, max(max_h, (width - gap * (weeks - 1)) / weeks))
    cw = min((width - gap * (weeks - 1)) / weeks, max_h * 1.5)  # fill the width, never a long brick
    cell = min(cw, max_h)
    vals = sorted(v for v in daily.values() if v > 0)
    qs = [vals[int(len(vals) * q)] for q in (.25, .5, .75, .93)] if vals else [1, 2, 3, 4]

    def level(v):
        if not v:
            return 0
        return 1 + sum(v > q for q in qs[:3]) if v < qs[3] else 4

    months = ("J F M A M J J A S O N D" if lang == "en" else "J F M A M J J A S O N D").split()
    names = ("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec" if lang == "en"
             else "janv. févr. mars avr. mai juin juil. août sept. oct. nov. déc.").split()
    parts, seen = [], set()
    for i in range((end - start).days + 1):
        d = start + dt.timedelta(days=i)
        if d < days[0].replace(day=1):
            continue
        w, wd = (d - start).days // 7, d.weekday()
        x, y = w * (cw + gap), 26 + wd * (cell + gap)
        v = daily.get(d.isoformat(), 0)
        parts.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{cw:.1f}" height="{cell:.1f}" rx="{min(cw, cell)*.28:.1f}" '
                     f'fill="{th["cells"][level(v)]}"/>')
        if d.day <= 7 and d.month not in seen and wd == 0:
            seen.add(d.month)
            parts.append(f'<text x="{x:.1f}" y="14" class="cal-m">{names[d.month-1]}</text>')
    h = 26 + 7 * (cell + gap)
    used = max(1.0, weeks * (cw + gap) - gap)  # the real width, so a short year can be centred
    return f'<svg viewBox="0 0 {used:.0f} {h:.0f}" width="{used:.0f}" height="{h:.0f}">{"".join(parts)}</svg>'



def compact(n) -> str:
    n = float(n)
    if n >= 1_000_000_000:
        return f"{n / 1_000_000_000:.0f}B" if n >= 10_000_000_000 else f"{n / 1_000_000_000:.1f}B"
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 10_000:
        return f"{n / 1000:.1f}k".replace(".0k", "k")
    return f"{int(n):,}"


def stat_html(t, hero=False) -> str:
    if not t:
        return ""
    sub = f'<div class="s-sub">{esc(t.get("sub"))}</div>' if t.get("sub") else ""
    cls = "stat hero" if hero else "stat"
    return f'<div class="{cls}"><div class="s-num">{esc(t["display"])}</div><div class="s-label">{esc(t["label"])}</div>{sub}</div>'


def donut_html(ch: dict, th: dict, lang: str) -> str:
    slices = sorted(ch["slices"], key=lambda s: KIND_ORDER.index(s["id"]) if s["id"] in KIND_ORDER else 99)
    total = sum(s["value"] for s in slices) + (ch.get("rest") or 0)
    R, r, cx = 92, 62, 100
    import math
    arcs, a0 = [], -math.pi / 2
    for s in slices:
        frac = s["value"] / total
        a1 = a0 + frac * 2 * math.pi
        gap = 0.025 if len(slices) > 1 else 0
        b0, b1 = a0 + gap / 2, a1 - gap / 2
        large = 1 if (b1 - b0) > math.pi else 0
        col = th["kinds"][KIND_ORDER.index(s["id"])] if s["id"] in KIND_ORDER else th["faint"]
        p = (f"M{cx + R * math.cos(b0):.2f},{cx + R * math.sin(b0):.2f} A{R},{R} 0 {large} 1 {cx + R * math.cos(b1):.2f},{cx + R * math.sin(b1):.2f} "
             f"L{cx + r * math.cos(b1):.2f},{cx + r * math.sin(b1):.2f} A{r},{r} 0 {large} 0 {cx + r * math.cos(b0):.2f},{cx + r * math.sin(b0):.2f} Z")
        arcs.append(f'<path d="{p}" fill="{col}"/>')
        a0 = a1
    top = max(slices, key=lambda s: s["value"])
    pct = round(100 * top["value"] / total)
    svg = (f'<svg viewBox="0 0 200 200">{"".join(arcs)}'
           f'<text x="100" y="98" text-anchor="middle" class="d-pct">{pct}%</text>'
           f'<text x="100" y="122" text-anchor="middle" class="d-cap">{esc(top["label"].split(" ")[0].lower() if lang == "en" else top["label"].split(" ")[0])}</text></svg>')
    legend = []
    for s in sorted(slices, key=lambda s: -s["value"]):
        col = th["kinds"][KIND_ORDER.index(s["id"])] if s["id"] in KIND_ORDER else th["faint"]
        share = round(100 * s["value"] / total)
        legend.append(f'<div class="lg"><span class="lg-ic" style="color:{col};background:{col}1f">{icon(s["icon"], 17)}</span>'
                      f'<span class="lg-t">{esc(s["label"])}</span><span class="lg-v">{share if share >= 1 else "<1"}%</span></div>')
    return f'<div class="donut">{svg}<div class="legend">{"".join(legend)}</div></div>'


def bars_html(ch: dict, th: dict, lang: str) -> str:
    rows = ch["rows"]
    mx = max(r["value"] for r in rows)
    out = []
    for r in rows:
        av = data_uri(r.get("avatar"), 96) if r.get("avatar") else None
        face = (f'<img class="b-av" src="{av}"/>' if av else
                f'<span class="b-av b-ic">{icon(r.get("icon") or "sparkle", 18)}</span>')
        w = max(1.5, 100 * r["value"] / mx)
        out.append(f'<div class="brow">{face}<div class="b-main"><div class="b-top"><span class="b-name">{esc(r["name"])}</span>'
                   f'<span class="b-val">{compact(r["value"])}</span></div><div class="b-track"><div class="b-fill" style="width:{w:.1f}%"></div></div></div></div>')
    return "".join(out)


def mini_columns(values, labels, th) -> str:
    mx = max(values) or 1
    cols = "".join(f'<div class="mc"><div class="mc-bar" style="height:{max(3, 100 * v / mx):.0f}%"></div>'
                   f'<div class="mc-l">{esc(l)}</div></div>' for v, l in zip(values, labels))
    return f'<div class="minicols">{cols}</div>'


CHART_ICONS = {"donut": "chart-donut", "agents": "users-three", "agent-kinds": "sparkle", "hours": "clock",
               "weekdays": "calendar-blank", "harnesses": "terminal-window", "facts": "sparkle", "timeline": "calendar-dots"}


def card_head(kind: str, title: str, meta: str = "") -> str:
    """A Cozy card header: a small glass chip with the icon, the title in Inter semibold, a quiet meta."""
    return (f'<div class="c-head"><span class="c-title"><span class="c-ic">{icon(CHART_ICONS.get(kind, "sparkle"), 15)}</span>'
            f'{esc(title)}</span><span class="c-meta">{esc(meta)}</span></div>')


def chart_html(ch: dict, th: dict, lang: str) -> str:
    if not ch:
        return ""
    since = ""
    if ch.get("since"):
        d = dt.date.fromisoformat(ch["since"][:10])
        if (d - dt.date(d.year, 1, 1)).days > 45:
            m = ("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec" if lang == "en"
                 else "janv. févr. mars avr. mai juin juil. août sept. oct. nov. déc.").split()[d.month - 1]
            since = f"{'since' if lang == 'en' else 'depuis'} {m} {d.day}" if lang == "en" else f"depuis le {d.day} {m}"
    unit = ch.get("unit") or ""
    meta = " · ".join(x for x in [unit if ch["kind"] in ("donut", "agents") else "", since] if x)
    head = card_head(ch["kind"], ch["title"], meta)
    if ch["kind"] == "donut":
        body = donut_html(ch, th, lang)
    elif ch["kind"] in ("agents", "agent-kinds"):
        body = f'<div class="bars">{bars_html(ch, th, lang)}</div>'
    elif ch["kind"] == "hours":
        body = mini_columns(ch["values"], [str(h) if h % 6 == 0 else "" for h in range(24)], th)
    elif ch["kind"] == "weekdays":
        body = mini_columns(ch["values"], ch["labels"], th)
    else:
        body = ""
    return f'<div class="chart">{head}{body}</div>'


def harness_html(ch: dict, th: dict) -> str:
    """Favourite harnesses as a quiet strip of columns: name, sessions, models and tokens, a share line."""
    rows = ch["rows"][:3]
    total = sum(r["value"] for r in rows) or 1
    cols = []
    for r in rows:
        sub = " · ".join(r.get("models", []))
        tok = f' · {r["tokens"]} tokens' if r.get("tokens") else ""
        cols.append(f'<div class="hz"><div class="hz-name">{esc(r["name"])}</div>'
                    f'<div class="hz-num">{compact(r["value"])}<span>sessions{esc(tok)}</span></div>'
                    f'<div class="hz-track"><div style="width:{max(2, 100 * r["value"] / total):.1f}%"></div></div>'
                    + (f'<div class="hz-sub">{esc(sub)}</div>' if sub else "") + '</div>')
    return f'<div class="hzs" style="grid-template-columns:repeat({len(cols)},1fr)">{"".join(cols)}</div>'


def facts_html(notes: list, title: str = "") -> str:
    """The small facts as one line of label and value pairs, under the timeline."""
    items = []
    for n in notes:
        k, _, v = n["text"].partition(": ")
        if not v:
            k, v = n["text"], ""
        items.append(f'<span class="fx"><span class="fx-k">{esc(k)}</span><span class="fx-v">{esc(v)}'
                     + (f' <em>{esc(n["detail"])}</em>' if n.get("detail") else "") + '</span></span>')
    return f'<div class="facts">{"".join(items)}</div>'


KIND_SHORT = {"en": {"code": "Code", "games": "Games", "create": "Images", "stories": "Stories", "life": "Life",
                      "learn": "Learning"},
              "fr": {"code": "Code", "games": "Jeux", "create": "Images", "stories": "Histoires", "life": "Vie",
                     "learn": "Savoir"}}


def mix(fg: str, bg: str, t: float) -> str:
    """fg over bg at opacity t, as a solid colour, so slice text contrast can be judged."""
    a, b = hex_rgb(fg), hex_rgb(bg)
    return "#" + "".join(f"{round(a[i] * t + b[i] * (1 - t)):02x}" for i in range(3))


def text_on(hexc: str) -> str:
    r, g, b = (c / 255 for c in hex_rgb(hexc))
    lum = 0.2126 * r ** 2.2 + 0.7152 * g ** 2.2 + 0.0722 * b ** 2.2
    return "#1F2328" if lum > 0.32 else "#FFFFFF"


def pie_svg(items: list, th: dict, size: int = 250, lang: str = "en") -> str:
    """A thin ring with the breakdown typeset inside it: one line per segment (dot or avatar,
    name, share), no legend outside. Segments under 5 % merge into one "N more" line; a leftover
    under 3 % is left out so the ring and its lines always agree."""
    import math
    items = [i for i in items if i["value"] > 0]
    total = sum(i["value"] for i in items) or 1
    big = [i for i in items if i["value"] / total >= .05]
    small = [i for i in items if i["value"] / total < .05]
    if small:
        rest = sum(i["value"] for i in small)
        if rest / total >= .03:
            n = len(small)
            name = (f"{n} more" if lang == "en" else f"{n} autres") if n > 1 else small[0]["label"]
            big.append({"label": name, "value": rest, "color": th["faint"] if n > 1 else small[0]["color"]})
    big = big[:5]
    total = sum(i["value"] for i in big) or 1
    c, stroke = size / 2, 9
    R = c - stroke / 2 - 1
    gap = math.radians(4) if len(big) > 1 else 0
    arcs, a0 = [], -math.pi / 2
    for it in big:
        sweep = it["value"] / total * 2 * math.pi
        b0, b1 = a0 + gap / 2, a0 + sweep - gap / 2
        if len(big) == 1:
            arcs.append(f'<circle cx="{c}" cy="{c}" r="{R:.1f}" fill="none" stroke="{it["color"]}" stroke-width="{stroke}"/>')
        elif b1 > b0:
            large = 1 if (b1 - b0) > math.pi else 0
            arcs.append(f'<path d="M{c + R * math.cos(b0):.2f},{c + R * math.sin(b0):.2f} A{R:.1f},{R:.1f} 0 {large} 1 '
                        f'{c + R * math.cos(b1):.2f},{c + R * math.sin(b1):.2f}" fill="none" stroke="{it["color"]}" '
                        f'stroke-width="{stroke}" stroke-linecap="round"/>')
        a0 += sweep
    track = f'<circle cx="{c}" cy="{c}" r="{R:.1f}" fill="none" stroke="{th["track"]}" stroke-width="{stroke}"/>'
    # the lines inside the hole, centred as a block
    line_h = 28
    w = min(size - 92, max(150, 74 + 8.6 * max(len(i["label"]) for i in big)))  # widest name sets the block
    top = c - (len(big) * line_h) / 2 + line_h / 2
    x0, x1 = c - w / 2, c + w / 2
    rows = []
    for k, it in enumerate(big):
        y = top + k * line_h
        pct = round(100 * it["value"] / total)
        if it.get("img"):
            cid = f"rg{abs(hash((it['label'], k))) % 999999}"
            mark = (f'<clipPath id="{cid}"><circle cx="{x0 + 8:.1f}" cy="{y:.1f}" r="9"/></clipPath>'
                    f'<image href="{it["img"]}" x="{x0 - 1:.1f}" y="{y - 9:.1f}" width="18" height="18" '
                    f'clip-path="url(#{cid})" preserveAspectRatio="xMidYMid slice"/>'
                    f'<circle cx="{x0 + 8:.1f}" cy="{y:.1f}" r="9.5" fill="none" stroke="{it["color"]}" stroke-width="1.6"/>')
        else:
            mark = f'<circle cx="{x0 + 8:.1f}" cy="{y:.1f}" r="4.5" fill="{it["color"]}"/>'
        rows.append(f'{mark}<text x="{x0 + 24:.1f}" y="{y + 5:.1f}" class="r-name">{esc(it["label"])}</text>'
                    f'<text x="{x1:.1f}" y="{y + 5:.1f}" class="r-pct">{pct}%</text>')
    return (f'<svg class="pie" viewBox="0 0 {size} {size}" width="{size}" height="{size}">'
            f'{track}{"".join(arcs)}{"".join(rows)}</svg>')


def _hex_ok(c) -> bool:
    return isinstance(c, str) and len(c) == 7 and c[0] == "#" and all(x in "0123456789abcdefABCDEF" for x in c[1:])


def _lum(hexc: str) -> float:
    def ch(v):
        v /= 255
        return v / 12.92 if v <= .03928 else ((v + .055) / 1.055) ** 2.4
    r, g, b = (ch(v) for v in hex_rgb(hexc))
    return .2126 * r + .7152 * g + .0722 * b


def legible(col: str, th: dict, need: float = 1.8) -> str:
    """A brand colour that would vanish into the panel (OpenCode's near-white on the light theme)
    is pulled toward the text colour until the ring and its dot can be seen."""
    for _ in range(8):
        a, b = _lum(col), _lum(th["bg"])
        if (max(a, b) + .05) / (min(a, b) + .05) >= need:
            break
        col = mix(th["ink"], col, .22)
    return col


def agent_colours(rows: list, th: dict) -> list:
    import zlib
    used, out = set(), []
    for r in rows:
        if _hex_ok(r.get("color")):
            col = r["color"]
        elif str(r.get("name", "")).strip().lower() == "nova":
            col = NOVA
        elif r.get("leafApps") or r.get("icon") == "leaf":
            col = DOMAIN["foundation"]
        else:
            i = zlib.crc32(str(r.get("name", "")).lower().encode()) % len(AGENT_PALETTE)
            for k in range(len(AGENT_PALETTE)):
                if AGENT_PALETTE[(i + k) % len(AGENT_PALETTE)] not in used:
                    i = (i + k) % len(AGENT_PALETTE)
                    break
            col = AGENT_PALETTE[i]
        used.add(col)
        out.append(legible(col, th))
    return out


def harness_colours(rows: list, th: dict) -> list:
    import re as _re
    out = []
    for i, r in enumerate(rows):
        key = _re.sub(r"[^a-z0-9]", "", str(r.get("id") or r.get("name") or "").lower())
        col = r.get("color") if _hex_ok(r.get("color")) else HARNESS_COLOURS.get(key)             or HARNESS_COLOURS.get(_re.sub(r"[^a-z0-9]", "", str(r.get("name", "")).lower()))             or AGENT_PALETTE[(i + 3) % len(AGENT_PALETTE)]
        out.append(legible(col, th))
    return out


def ramp(base: str, th: dict, n: int) -> list:
    """n solid shades of one colour, strongest first, mixed toward the panel colour."""
    steps = [1, .66, .44, .3, .24, .2, .18][:max(n, 1)]
    return [mix(base, th["bg"], t) for t in steps] + [mix(base, th["bg"], .26)] * max(0, n - len(steps))


def pie_chart_html(ch: dict, th: dict, lang: str) -> str:
    """Kinds of work, favourite Agents or favourite harnesses as one titled pie."""
    since = ""
    if ch.get("since"):
        d = dt.date.fromisoformat(ch["since"][:10])
        if (d - dt.date(d.year, 1, 1)).days > 45:
            m = ("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec" if lang == "en"
                 else "janv. févr. mars avr. mai juin juil. août sept. oct. nov. déc.").split()[d.month - 1]
            since = f"since {m} {d.day}" if lang == "en" else f"depuis le {d.day} {m}"
    meta = " · ".join(x for x in [ch.get("unit") or "", since] if x)
    if ch["kind"] == "donut":
        items = [{"label": KIND_SHORT.get(lang, KIND_SHORT["en"]).get(s["id"], s["label"]), "value": s["value"],
                  "color": th["kinds"][KIND_ORDER.index(s["id"])] if s["id"] in KIND_ORDER else th["faint"]}
                 for s in sorted(ch["slices"], key=lambda s: -s["value"])]
        icon_name = "donut"
    elif ch["kind"] in ("agents", "agent-kinds"):
        rows = sorted(ch["rows"], key=lambda r: -r["value"])
        cols = agent_colours(rows, th) if ch["kind"] == "agents" else ramp(th["brand"], th, len(rows))
        items = [{"label": r["name"], "value": r["value"], "color": cols[i],
                  "img": data_uri(r.get("avatar"), 96) if r.get("avatar") else None} for i, r in enumerate(rows)]
        icon_name = "agents"
    else:  # harnesses
        rows = sorted(ch["rows"], key=lambda r: -r["value"])
        cols = harness_colours(rows, th)
        items = [{"label": r["name"], "value": r["value"], "color": cols[i]} for i, r in enumerate(rows)]
        icon_name = "harnesses"
    return (f'<div class="pie-card"><div class="p-head"><div class="p-title">{esc(ch["title"])}</div>'
            f'<div class="p-meta">{esc(meta)}</div></div>{pie_svg(items, th, 276, lang)}</div>')


def build_html(story: dict, theme: str, brand: str | None = None) -> str:
    main = str((story.get("agent") or {}).get("name") or "").strip().lower()
    th = cozy_theme(theme, brand or story.get("brand") or (NOVA if main == "nova" else DOMAIN["presence"]))
    if story.get("avatars") is False:  # the Agent judged an avatar not safe to share: none are shown
        story = json.loads(json.dumps(story))
        (story.get("agent") or {})["avatar"] = None
        for c in story.get("charts") or []:
            for r in c.get("rows") or []:
                r["avatar"] = None
    lang = story.get("lang", "en")
    agent = story.get("agent") or {}
    person = story.get("person") or {}
    a_img = data_uri(agent.get("avatar"), 160)
    hero = story.get("hero")
    tiles = story.get("tiles") or []
    persona = story.get("persona") or {}
    headline = story.get("headline") or persona.get("line") or ""
    charts = story.get("charts") or []
    rhythm = story.get("rhythm") or {}
    mosaic = [m for m in (story.get("mosaic") or []) if m.get("asset")]

    # Four big pictures, never a strip of thumbnails: the Agent's reviewed pick, else spread evenly.
    ribbon = ""
    reviewed = [m if isinstance(m, dict) else {"asset": m} for m in (story.get("ribbon") or [])]
    picks = reviewed[:4] if reviewed else [mosaic[round(i * (len(mosaic) - 1) / 3)] for i in range(4)] if len(mosaic) >= 4 else []
    pics = [p for p in (data_uri(m["asset"], 640, square=False) for m in picks) if p]
    if len(pics) >= 3:
        ribbon = '<div class="ribbon">' + "".join(f'<img src="{p}"/>' for p in pics) + "</div>"

    # The backdrop is the person's own wallpaper, as in the shell; Cozy's glow when there is none.
    bd = story.get("backdrop")
    bd_img = data_uri(bd.get("asset") if isinstance(bd, dict) else bd, 1600, square=False) if bd else None
    rgba = th["rgba"]
    glow = (f"radial-gradient(120% 90% at 85% 0%, {rgba(hex_rgb(th['brand']), .16 if th['dark'] else .14)}, transparent 60%),"
            f"radial-gradient(90% 80% at 0% 100%, rgb(124 77 255 / {.10 if th['dark'] else .08}), transparent 65%),"
            f"{th['backdrop_base']}")
    backdrop = f'url("{bd_img}") center/cover no-repeat, {th["backdrop_base"]}' if bd_img else glow

    since = ""
    if story.get("since"):
        d = dt.date.fromisoformat(story["since"][:10])
        mn = ("January February March April May June July August September October November December" if lang == "en"
              else "janvier février mars avril mai juin juillet août septembre octobre novembre décembre").split()[d.month - 1]
        since = (f"First day · {mn} {d.day}" if lang == "en" else f"Premier jour · {d.day} {mn}")

    daily = rhythm.get("daily") or {}
    cal = calendar_svg(daily, th, lang, width=976, max_h=19) if len([v for v in daily.values() if v]) >= 3 else ""
    stats = stat_html(hero, True) + "".join(stat_html(t) for t in tiles[:4])
    n_stats = (1 if hero else 0) + min(4, len(tiles))
    cols = {5: "1.35fr 1fr 1fr 1fr 1fr", 4: "1.35fr 1fr 1fr 1fr", 3: "1.4fr 1fr 1fr", 2: "1fr 1fr", 1: "1fr"}.get(n_stats, "1fr")

    by_slot = {c["slot"]: c for c in charts}
    # Three pies side by side, labels written inside, no legends. A stand-in (hours, week) keeps its columns.
    trio = [c for c in (by_slot.get("kinds"), by_slot.get("work"), by_slot.get("harnesses")) if c]
    pies_html = "".join(pie_chart_html(c, th, lang) if c["kind"] in ("donut", "agents", "agent-kinds", "harnesses")
                        else chart_html(c, th, lang) for c in trio)
    notes = story.get("notes") or []
    facts = facts_html(notes[:4]) if notes else ""
    leaf = icon("leaf", 17)
    title = str(story.get("title"))
    timeline_label = "Chaque jour" if lang == "fr" else "Every day"
    timeline_meta = "messages et commits" if lang == "fr" else "messages and commits"
    kicker = "Leaf · bilan de l'année" if lang == "fr" else "Leaf · Year in review"
    glass = (f"border:1px solid {th['line']};background:{th['glass']};-webkit-backdrop-filter:{th['filter']};"
             f"backdrop-filter:{th['filter']}")
    hair = th["line"]

    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
{font_css()}
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{width:1080px;height:1350px;overflow:hidden}}
body{{font-family:'Inter',system-ui,sans-serif;color:{th['ink']};-webkit-font-smoothing:antialiased;
  font-feature-settings:'tnum' 1,'cv11' 1;background:{backdrop};position:relative}}
.page{{position:absolute;inset:0;padding:24px;display:flex;flex-direction:column;gap:12px}}
.panel{{{glass};border-radius:20px;box-shadow:{th['shadow']};padding:24px 28px;min-width:0}}
.top{{flex:none;display:flex;flex-direction:column;gap:20px}}
.bottom{{flex:1 1 auto;display:flex;flex-direction:column;gap:22px}}
.head{{display:flex;align-items:center;justify-content:space-between}}
.app{{display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;color:{th['strong']}}}
.chip{{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;flex:none;color:{th['brand']};
  background:{th['tint']};box-shadow:inset 0 0 0 1px {hair}}}
.app .chip{{background:{th['brand_soft']};box-shadow:none}}
.who{{display:flex;align-items:center;gap:12px}}
.who-txt{{text-align:right;line-height:1.25}}
.who-name{{font-size:15px;font-weight:600;color:{th['strong']}}}
.who-with{{font-size:13px;color:{th['soft']}}}
.av{{width:40px;height:40px;border-radius:50%;object-fit:cover;box-shadow:0 0 0 2px {th['brand']}}}
.ribbon{{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}}
.ribbon img{{width:100%;aspect-ratio:16/10;border-radius:14px;object-fit:cover;box-shadow:inset 0 0 0 1px {hair}}}
.title-row{{display:flex;align-items:flex-end;justify-content:space-between;gap:24px}}
.year{{font-family:'Lora',Georgia,serif;font-weight:500;font-size:{'100px' if ribbon else '150px'};line-height:.82;letter-spacing:-.04em;color:{th['strong']}}}
.year i{{font-style:italic;color:{th['brand']};font-weight:400}}
.since{{font-size:14px;color:{th['soft']};margin-top:12px;display:flex;align-items:center;gap:6px}}
.since svg{{color:{th['brand']}}}
.persona{{text-align:right;max-width:560px;text-wrap:balance}}
.persona-tag{{font-size:13px;color:{th['soft']}}}
.persona-name{{font-family:'Lora',Georgia,serif;font-style:italic;font-size:40px;line-height:1.05;color:{th['strong']};margin-top:2px}}
.headline{{font-family:'Lora',Georgia,serif;font-size:19px;line-height:1.35;color:{th['soft']};margin-top:6px}}
.stats{{display:grid;grid-template-columns:{cols};border-top:1px solid {hair};padding-top:18px}}
.stat{{padding:0 14px 0 18px;border-left:1px solid {hair};min-width:0}}
.stat:first-child{{padding-left:0;border-left:0}}
.s-num{{font-size:40px;font-weight:600;letter-spacing:-.04em;line-height:1;white-space:nowrap;color:{th['strong']}}}
.hero .s-num{{font-size:56px;letter-spacing:-.05em;line-height:.9;color:{th['brand']}}}
.s-label{{font-size:15px;margin-top:8px;text-wrap:balance}}
.hero .s-label{{font-size:16px;font-weight:600;color:{th['strong']}}}
.s-sub{{font-size:13px;color:{th['soft']};margin-top:3px}}
.charts{{display:grid;grid-template-columns:1fr 1fr;gap:40px}}
.charts.one{{grid-template-columns:1fr}}
.chart,.sec{{min-width:0}}
.c-head{{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}}
.c-title{{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:600;color:{th['strong']}}}
.c-ic{{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;color:{th['brand']};
  background:{th['tint']};box-shadow:inset 0 0 0 1px {hair}}}
.c-meta{{font-size:13px;color:{th['soft']}}}
.donut{{display:flex;align-items:center;gap:22px}}
.donut>svg{{width:158px;height:158px;flex:none}}
.d-pct{{font-family:Inter,sans-serif;font-weight:600;font-size:34px;fill:{th['strong']};letter-spacing:-.04em}}
.d-cap{{font-family:Inter,sans-serif;font-size:15px;fill:{th['soft']}}}
.legend{{display:flex;flex-direction:column;gap:5px;flex:1;min-width:0}}
.lg{{display:flex;align-items:center;gap:10px;font-size:15px}}
.lg-ic{{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;flex:none}}
.lg-t{{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}
.lg-v{{font-size:14px;color:{th['soft']};font-weight:500}}
.bars{{display:flex;flex-direction:column;gap:6px}}
.brow{{display:flex;align-items:center;gap:12px}}
.b-av{{width:28px;height:28px;border-radius:50%;object-fit:cover;flex:none;box-shadow:inset 0 0 0 1px {hair}}}
.b-ic{{display:grid;place-items:center;background:{th['tint']};color:{th['brand']}}}
.b-main{{flex:1;min-width:0}}
.b-top{{display:flex;justify-content:space-between;font-size:15px;margin-bottom:4px}}
.b-val{{font-size:14px;color:{th['soft']};font-weight:500}}
.b-track{{height:5px;border-radius:9px;background:{th['track']}}}
.b-fill{{height:100%;border-radius:9px;background:{th['brand']}}}
.minicols{{display:flex;align-items:flex-end;gap:5px;height:140px}}
.mc{{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:6px}}
.mc-bar{{width:100%;border-radius:5px 5px 2px 2px;background:{th['brand']}}}
.mc-l{{font-size:12px;color:{th['soft']};height:14px}}
.hzs{{display:grid;gap:40px}}
.hz{{min-width:0}}
.hz-name{{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:600;color:{th['strong']}}}
.hz-num{{font-size:30px;font-weight:600;letter-spacing:-.03em;color:{th['strong']};margin-top:8px;line-height:1}}
.hz-num span{{font-size:14px;font-weight:400;letter-spacing:0;color:{th['soft']};margin-left:6px}}
.hz-track{{height:4px;border-radius:9px;background:{th['track']};margin-top:10px}}
.hz-track div{{height:100%;border-radius:9px;background:{th['brand']}}}
.hz-sub{{font-size:13px;color:{th['soft']};margin-top:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}
.pies{{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}}
.pie-card{{display:flex;flex-direction:column;align-items:center;min-width:0}}
.p-head{{text-align:center;margin-bottom:16px}}
.p-title{{font-size:15px;font-weight:600;color:{th['strong']}}}
.p-meta{{font-size:13px;color:{th['soft']};margin-top:3px}}
.pie{{display:block}}
.r-name{{font-family:Inter,sans-serif;font-size:14px;font-weight:500;fill:{th['ink']}}}
.r-pct{{font-family:Inter,sans-serif;font-size:14px;font-weight:600;fill:{th['strong']};text-anchor:end}}
.rhythm{{flex:1 1 auto;display:flex;flex-direction:column;min-height:0}}
.rhythm svg{{display:block;margin:auto}}
.cal-m{{font-family:Inter,sans-serif;font-size:12px;fill:{th['soft']}}}
.facts{{display:flex;justify-content:space-between;gap:16px;margin-top:14px;font-size:14px}}
.fx-k{{color:{th['soft']};margin-right:7px}}
.fx-v{{font-weight:600;color:{th['strong']}}}
.fx-v em{{font-style:normal;font-weight:400;color:{th['soft']}}}
.foot{{flex:none;display:flex;justify-content:space-between;align-items:center;border-top:1px solid {hair};
  padding-top:14px;font-size:13px;color:{th['soft']}}}
.foot b{{display:flex;align-items:center;gap:8px;font-weight:600;color:{th['strong']}}}
.foot b svg{{color:{th['brand']}}}
.foot span{{font-family:'Lora',Georgia,serif;font-style:italic;font-size:15px}}
</style></head><body>
<div class="page">
  <div class="panel top">
    <div class="head"><div class="app"><span class="chip">{leaf}</span>{esc(kicker)}</div>
      <div class="who"><div class="who-txt"><div class="who-name">{esc(person.get('name'))}</div>
        <div class="who-with">{'avec' if lang == 'fr' else 'with'} {esc(agent.get('name'))}</div></div>{f'<img class="av" src="{a_img}"/>' if a_img else ''}</div></div>
    {ribbon}
    <div class="title-row">
      <div><div class="year">{esc(title[:2])}<i>{esc(title[2:])}</i></div>{f'<div class="since">{icon("flag", 14)}{esc(since)}</div>' if since else ''}</div>
      <div class="persona"><div class="persona-tag">{'Ton année en' if lang == 'fr' else 'Your year as'}</div>
        <div class="persona-name">{esc(persona.get('name'))}</div><div class="headline">{esc(headline)}</div></div>
    </div>
    <div class="stats">{stats}</div>
  </div>
  <div class="panel bottom">
    {f'<div class="pies" style="grid-template-columns:repeat({len(trio)},1fr)">{pies_html}</div>' if pies_html else ''}
    <div class="rhythm">{f'<div class="p-head"><div class="p-title">{esc(timeline_label)}</div><div class="p-meta">{esc(timeline_meta)}</div></div>' if cal else ''}{cal}{facts}</div>
    <div class="foot"><b>{leaf}{esc(story.get('footer'))}</b><span>{esc(story.get('signature') or '')}</span></div>
  </div>
</div></body></html>"""


FIT_JS = """() => {
    const pg = document.querySelector('.page'), f = document.querySelector('.foot');
    const r = document.querySelector('.rhythm');
    const slack = r ? r.clientHeight - [...r.children].reduce((h, c) => h + c.getBoundingClientRect().height, 0) : 0;
    const wide = [...document.querySelectorAll('.panel')].some(pn => {
        const edge = pn.getBoundingClientRect().right - 20;
        return [...pn.querySelectorAll('svg, img')].some(el => el.getBoundingClientRect().right > edge + 1);
    });
    return {overflow: wide || pg.scrollHeight > pg.clientHeight + 1 || (f && f.getBoundingClientRect().bottom > 1350 - 20),
            free: Math.round(slack)};
}"""


def browser_binary() -> str | None:
    """A Chromium-family browser already on the machine: Edge ships with Windows."""
    import shutil
    env = os.environ.get("LEAF_YIR_BROWSER")
    if env and os.path.exists(env):
        return env
    pf = [os.environ.get(k) for k in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA") if os.environ.get(k)]
    candidates = [os.path.join(p, *rel) for p in pf for rel in (
        ("Microsoft", "Edge", "Application", "msedge.exe"), ("Google", "Chrome", "Application", "chrome.exe"))]
    candidates += ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                   "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    for c in candidates:
        if os.path.exists(c):
            return c
    for name in ("msedge", "microsoft-edge", "google-chrome", "chromium", "chromium-browser", "chrome"):
        if shutil.which(name):
            return shutil.which(name)
    return None


def capture(page: str, out: pathlib.Path, width=1080, height=1350, fit=True) -> dict:
    """Render HTML to a 2x PNG. Playwright when installed, else a headless Edge or Chrome already
    on the machine. Returns {"overflow", "free", "renderer"}."""
    html_path = out.with_suffix(".html")
    html_path.write_text(page, encoding="utf-8")
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        sync_playwright = None
    if sync_playwright:
        with sync_playwright() as p:
            b = p.chromium.launch()
            try:
                pg = b.new_page(viewport={"width": width, "height": height}, device_scale_factor=2)
                pg.set_content(page, wait_until="load")
                pg.evaluate("document.fonts.ready")
                result = pg.evaluate(FIT_JS) if fit else {"overflow": False, "free": 0}
                pg.screenshot(path=str(out), full_page=False)
            finally:
                b.close()
        return dict(result, renderer="playwright")
    exe = browser_binary()
    if not exe:
        raise SystemExit("No renderer: install Python Playwright (pip install playwright, then "
                         "python -m playwright install chromium) or Microsoft Edge / Google Chrome.")
    import subprocess
    import tempfile
    url = html_path.resolve().as_uri()
    with tempfile.TemporaryDirectory() as profile:
        base = [exe, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
                "--no-default-browser-check", f"--user-data-dir={profile}", "--force-device-scale-factor=2",
                f"--window-size={width},{height}", "--virtual-time-budget=15000"]
        subprocess.run(base + [f"--screenshot={out.resolve()}", url], capture_output=True, timeout=180)
        result = {"overflow": False, "free": 0}
        if fit:
            probe = html_path.with_name(html_path.stem + ".fit.html")
            probe.write_text(page.replace("</body>", "<script>document.fonts.ready.then(() => {"
                                          "document.body.setAttribute('data-fit', JSON.stringify((" + FIT_JS +
                                          ")()));});</script></body>"), encoding="utf-8")
            dom = subprocess.run(base + ["--dump-dom", probe.resolve().as_uri()], capture_output=True,
                                 timeout=180).stdout.decode("utf-8", "replace")
            probe.unlink(missing_ok=True)
            import re
            m = re.search(r'data-fit="([^"]+)"', dom)
            result = json.loads(html.unescape(m.group(1))) if m else {"overflow": None, "free": None}
    if not out.exists():
        raise SystemExit(f"The browser did not write {out}; try LEAF_YIR_BROWSER=<path to msedge or chrome>.")
    return dict(result, renderer=os.path.basename(exe))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("story")
    ap.add_argument("out")
    ap.add_argument("--theme", default="dark", choices=sorted(COZY), help="Cozy dark (default) or light")
    ap.add_argument("--brand", help="brand colour, #RRGGBB; default: story.brand, else Nova's magenta on Nova's cards, else presence rose")
    a = ap.parse_args()
    story = json.load(open(a.story, encoding="utf-8"))
    out = pathlib.Path(a.out)
    fit = capture(build_html(story, a.theme, a.brand), out)
    print(json.dumps({"png": str(out), "overflow": fit["overflow"], "free_px": fit["free"],
                      "renderer": fit["renderer"], "bytes": out.stat().st_size}))


if __name__ == "__main__":
    main()
