#!/usr/bin/env python3
"""Collect one person's year with Leaf as raw, verifiable facts.

Reads only through the trusted loopback RedLeaf API with the caller's signed execution
identity (REDLEAF_EXECUTION_TOKEN), plus local `git log` on repositories registered in
Leaf. Every probe is optional: a missing plugin, a 403 or an empty source is recorded
in `sources` and simply contributes nothing. Nothing is written anywhere but --out.

    python collect.py --year 2026 --out facts.json [--workers 4] [--skip-history] [--skip-git]

The output is facts, not a story: compose.py decides what is worth showing.
"""
from __future__ import annotations

import argparse
import collections
import concurrent.futures as cf
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kinds as K  # noqa: E402

BASE = os.environ.get("REDLEAF_URL", "http://127.0.0.1:18804").rstrip("/")
TOKEN = os.environ.get("REDLEAF_EXECUTION_TOKEN", "")
NOW = dt.datetime.now(dt.timezone.utc)

sources: dict[str, dict] = {}


class Unavailable(Exception):
    pass


def api(path: str, timeout: int = 120):
    if not TOKEN:
        raise SystemExit("REDLEAF_EXECUTION_TOKEN is not set; run this from a Leaf Agent session.")
    if not BASE.startswith(("http://127.0.0.1", "http://localhost", "http://[::1]")):
        raise SystemExit("Refusing to send the execution token to a non-loopback REDLEAF_URL.")
    req = urllib.request.Request(BASE + path, headers={"Authorization": "Bearer " + TOKEN})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 405, 410):
                raise Unavailable(f"{e.code} {path.split('?')[0]}")
            if attempt == 2:
                raise Unavailable(f"{e.code} {path.split('?')[0]}")
        except (urllib.error.URLError, TimeoutError) as e:
            if attempt == 2:
                raise Unavailable(f"{type(e).__name__} {path.split('?')[0]}")
        time.sleep(1.5 * (attempt + 1))


def jdata(entity) -> dict:
    d = entity.get("data")
    if isinstance(d, str):
        try:
            return json.loads(d)
        except ValueError:
            return {}
    return d or {}


def parse_ts(s):
    if not s:
        return None
    try:
        s = str(s).replace("Z", "+00:00")
        s = re.sub(r"(\.\d{6})\d+", r"\1", s)
        t = dt.datetime.fromisoformat(s)
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def entities(type_slug: str, page: int = 500):
    """Every readable entity of one type, oldest first, streamed page by page."""
    off = 0
    while True:
        d = api(f"/api/entities?type={urllib.parse.quote(type_slug)}&limit={page}&offset={off}&sort_by=created_at&sort_dir=asc", timeout=300)
        items = d.get("items", [])
        yield from items
        off += len(items)
        if len(items) < page:
            return


def probe(name):
    def wrap(fn):
        def run(ctx, *extra):
            t0 = time.time()
            try:
                result = fn(ctx, *extra)
                sources[name] = {"status": "ok", "seconds": round(time.time() - t0, 1)}
                return result
            except Unavailable as e:
                sources[name] = {"status": "unavailable", "detail": str(e)}
            except Exception as e:  # a broken probe must never sink the whole review
                sources[name] = {"status": "error", "detail": f"{type(e).__name__}: {e}"[:300]}
            return None
        run.__name__ = name
        return run
    return wrap


class Ctx:
    def __init__(self, year: int, tz: str | None):
        self.year = year
        self.start = dt.datetime(year, 1, 1, tzinfo=dt.timezone.utc)
        self.end = min(dt.datetime(year + 1, 1, 1, tzinfo=dt.timezone.utc), NOW)
        self.user_id = None
        self.tz = tz
        self.facts: dict = {}

    def in_year(self, t) -> bool:
        return t is not None and self.start <= t <= self.end

    def local(self, t: dt.datetime) -> dt.datetime:
        if self.tz:
            try:
                from zoneinfo import ZoneInfo
                return t.astimezone(ZoneInfo(self.tz))
            except Exception:
                pass
        return t.astimezone()


# --------------------------------------------------------------------------- identity

@probe("identity")
def p_identity(ctx: Ctx):
    me = api("/auth/execution-context")
    ident = me.get("identity", {})
    ben = ident.get("beneficiary") or {}
    actor = ident.get("actor") or {}
    ctx.user_id = ben.get("id") or me.get("subjectId")
    agents = []
    try:
        for a in entities("agent"):
            d = jdata(a)
            agents.append({"id": a["id"], "name": a["name"], "slug": a.get("slug"),
                           "avatar": d.get("avatar") or d.get("avatar_url"), "created": a["createdAt"]})
    except Unavailable:
        pass
    return {"person": {"id": ctx.user_id, "name": ben.get("name"), "avatar": ben.get("avatar")},
            "agent": {"kind": actor.get("kind"), "name": actor.get("name"), "entityId": actor.get("entityId"),
                      "avatar": actor.get("avatar")},
            "agents": agents}


# --------------------------------------------------------------------------- discussions

def owned(ctx, d: dict) -> bool:
    owner = d.get("owner_id")
    return not owner or not ctx.user_id or owner == ctx.user_id


@probe("discussions")
def p_discussions(ctx: Ctx):
    rows = []
    for e in entities("discussion"):
        d = jdata(e)
        t = parse_ts(e.get("createdAt"))
        if not ctx.in_year(t) or not owned(ctx, d):
            continue
        rows.append({"id": d.get("discussion_id") or e.get("slug"), "type": d.get("type") or "chat",
                     "agent": d.get("agent"), "title": e.get("name"), "created": e["createdAt"],
                     "messages": d.get("message_count") or 0, "confidential": bool(d.get("confidential"))})
    by_type = collections.Counter(r["type"] for r in rows)
    by_agent = collections.Counter(r["agent"] for r in rows if r["type"] != "heartbeat")
    people = [r for r in rows if r["type"] not in ("heartbeat",)]
    longest = sorted((r for r in people if r["type"] != "live" and not r["confidential"]),
                     key=lambda r: -r["messages"])[:5]
    first = min((r["created"] for r in rows), default=None)
    ctx.facts["_discussion_rows"] = rows
    return {"count": len(people), "heartbeats": by_type.get("heartbeat", 0), "byType": dict(by_type),
            "byAgent": dict(by_agent), "messagesTotal": sum(r["messages"] for r in people),
            "liveDays": by_type.get("live", 0), "first": first,
            "longest": [{"messages": r["messages"], "created": r["created"][:10]} for r in longest],
            "byMonth": dict(sorted(collections.Counter(r["created"][:7] for r in people).items()))}


def history(ctx, disc_id: str):
    """Yield user/assistant text records of one discussion, newest page first."""
    before = None
    pages = 0
    while True:
        q = f"/api/apps/nova/discussions/{disc_id}/history-page/compact?limit=500"
        if before:
            q += "&before=" + urllib.parse.quote(before)
        d = api(q, timeout=180)
        ctxs = {c.get("messageUid"): (c.get("metadata") or {}) for c in (d.get("messageContexts") or [])}
        for m in d.get("messages", []):
            if m.get("eventType") != "text" or m.get("role") not in ("user", "assistant"):
                continue
            meta = ctxs.get(m.get("messageUid")) or {}
            yield m, meta
        page = d.get("page") or {}
        pages += 1
        if not page.get("hasEarlier") or not page.get("oldestCursor") or pages > 400:
            return
        before = page["oldestCursor"]


AUTOMATED_PREFIXES = ("<nova-event", "<nova-context", "[internal]", "<task-notification", "<system-reminder")
WORD = re.compile(r"[\w’']+", re.UNICODE)
FR_HINT = re.compile(r"\b(je|tu|est|pas|c'est|c’est|merci|oui|avec|pour|mais|elle|très|ça|j'ai|j’ai)\b", re.I)
EN_HINT = re.compile(r"\b(the|and|you|is|it's|what|with|this|that|please|can|thanks|yes)\b", re.I)
EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿]")


def has_attachment(raw) -> bool:
    if not raw:
        return False
    try:
        v = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return False
    if isinstance(v, dict):
        return any(isinstance(x, list) and x for x in v.values())
    return bool(v)


def scan_one(ctx, row):
    out = {"user": [], "assistant_words": 0, "assistant_msgs": 0, "kinds": collections.Counter()}
    fallback = K.classify(row.get("title"), row.get("type"))
    msgs = []
    try:
        for m, meta in history(ctx, row["id"]):
            t = parse_ts(m.get("timestamp") or m.get("recordCreatedAt"))
            if not ctx.in_year(t):
                continue
            text = (m.get("content") or "").strip()
            if m["role"] == "assistant":
                out["assistant_msgs"] += 1
                out["assistant_words"] += len(WORD.findall(text))
                continue
            if not text or text.startswith(AUTOMATED_PREFIXES) or m.get("turnOrigin") not in (None, "user", "person"):
                continue
            lt = ctx.local(t)
            msgs.append((t, text))
            out["user"].append({
                "t": lt.isoformat(), "w": len(WORD.findall(text)),
                "fr": len(FR_HINT.findall(text)), "en": len(EN_HINT.findall(text)),
                "emoji": EMOJI.findall(text)[:6],
                "device": meta.get("device_type") or meta.get("device"), "input": meta.get("input"),
                "img": has_attachment(m.get("attachmentsJson")),
            })
    except Unavailable:
        out["error"] = True
    # kinds of work: each message by its own cues, a short reply inherits the one before it,
    # the discussion title is the fallback. Pages come newest first, so walk oldest first.
    if fallback and row.get("type") != "live":
        # a chat whose title says what it is counts whole as that kind; only LIVE days and
        # unreadable titles are sorted message by message
        out["kinds"][fallback] = len(msgs)
        msgs = []
    last = None
    for _, text in sorted(msgs, key=lambda x: x[0]):
        k = K.classify_text(text) if len(text) > 12 else None
        last = k or last or fallback
        out["kinds"][last or "unsorted"] += 1
    return row, out


@probe("conversation")
def p_conversation(ctx: Ctx, workers: int = 4):
    rows = [r for r in ctx.facts.get("_discussion_rows", []) if r["type"] != "heartbeat" and r["messages"] > 0]
    msgs, per_disc, a_words, a_msgs, errors = [], {}, 0, 0, 0
    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        for row, out in pool.map(lambda r: scan_one(ctx, r), rows):
            errors += 1 if out.get("error") else 0
            a_words += out["assistant_words"]
            a_msgs += out["assistant_msgs"]
            if out["user"]:
                per_disc[row["id"]] = (row, len(out["user"]), dict(out["kinds"]))
            msgs.extend(out["user"])
    if not msgs:
        return {"userMessages": 0}
    times = sorted(dt.datetime.fromisoformat(m["t"]) for m in msgs)
    days = collections.Counter(t.date().isoformat() for t in times)
    hours = collections.Counter(t.hour for t in times)
    weekdays = collections.Counter(t.strftime("%A") for t in times)
    months = collections.Counter(t.strftime("%Y-%m") for t in times)
    # longest run of consecutive active days
    ds = sorted(dt.date.fromisoformat(d) for d in days)
    best = run = 1
    best_end = ds[0]
    for a, b in zip(ds, ds[1:]):
        run = run + 1 if (b - a).days == 1 else 1
        if run > best:
            best, best_end = run, b
    devices = collections.Counter((m["device"] or "unknown") for m in msgs)
    inputs = collections.Counter((m["input"] or "typed") for m in msgs)
    emoji = collections.Counter(e for m in msgs for e in m["emoji"])
    fr = sum(1 for m in msgs if m["fr"] > m["en"])
    en = sum(1 for m in msgs if m["en"] > m["fr"])
    night = sum(v for h, v in hours.items() if h >= 23 or h < 5)
    busiest_day, busiest_n = days.most_common(1)[0]
    top_disc = sorted(per_disc.values(), key=lambda x: -x[1])[:5]
    kinds_total = collections.Counter()
    for _, _, kc in per_disc.values():
        kinds_total.update(kc)
    return {
        "userMessages": len(msgs), "userWords": sum(m["w"] for m in msgs),
        "agentWords": a_words,  # replies are stored as streamed chunks: count words, never chunks
        "activeDays": len(days), "firstDay": ds[0].isoformat(), "lastDay": ds[-1].isoformat(),
        "longestStreak": {"days": best, "end": best_end.isoformat(),
                          "start": (best_end - dt.timedelta(days=best - 1)).isoformat()},
        "busiestDay": {"date": busiest_day, "messages": busiest_n},
        "hours": {str(h): hours.get(h, 0) for h in range(24)},
        "peakHour": hours.most_common(1)[0][0], "nightShare": round(night / len(msgs), 3),
        "weekdays": dict(weekdays), "topWeekday": weekdays.most_common(1)[0][0],
        "months": dict(sorted(months.items())), "topMonth": months.most_common(1)[0][0],
        "devices": dict(devices), "inputs": dict(inputs), "images": sum(1 for m in msgs if m["img"]),
        "voiceMessages": sum(v for k, v in inputs.items() if k not in ("typed", "unknown")),
        "languages": {"fr": fr, "en": en},
        "topEmoji": emoji.most_common(5),
        "daily": dict(sorted(days.items())),
        "topDiscussions": [{"title": None if r["confidential"] else r["title"], "type": r["type"], "userMessages": n,
                            "confidential": r["confidential"]} for r, n, _ in top_disc],
        "kinds": dict(kinds_total),
        "discussionsScanned": len(rows), "discussionsUnreadable": errors,
        # private input for the kinds-of-work chart; titles never reach the card
        # confidential discussions count, but their titles never leave their discussion
        "byDiscussion": [{"id": r["id"], "title": None if r["confidential"] else r["title"], "type": r["type"], "agent": r["agent"],
                          "userMessages": n, "kinds": kc, "confidential": r["confidential"]}
                         for r, n, kc in sorted(per_disc.values(), key=lambda x: -x[1])],
    }


# --------------------------------------------------------------------------- AI sessions & compute

HARNESS_NAMES = {"claude-code": "Claude Code", "codex": "Codex", "opencode": "OpenCode", "gemini-cli": "Gemini CLI",
                 "cursor": "Cursor", "aider": "Aider"}


def _key(text) -> str:
    return re.sub(r"[^a-z0-9]", "", str(text or "").lower())


def provider_colours() -> dict:
    """Each harness's own brand colour, from its Provider entity (`color`), keyed loosely so
    a session's provider id ("claude-code") meets its Provider ("ClaudeCode", "Claude Code")."""
    out = {}
    try:
        for e in entities("provider"):
            d = jdata(e)
            col = d.get("color")
            if not (isinstance(col, str) and re.fullmatch(r"#[0-9A-Fa-f]{6}", col)):
                continue
            for k in (d.get("provider_type"), e.get("name"), (e.get("slug") or "").rsplit("-", 1)[0]):
                if _key(k):
                    out.setdefault(_key(k), col)
    except Unavailable:
        pass
    return out


def session_tokens(r: dict) -> tuple[int, int]:
    """(tokens read, tokens written) for one session, the same way for every harness.
    Anthropic-style harnesses report cache reads beside input; OpenAI-style ones fold the
    cached part into input. Add cache only when it is clearly separate."""
    inp = r.get("input_tokens") or 0
    cr = r.get("cache_read_input_tokens") or 0
    cc = r.get("cache_creation_input_tokens") or 0
    read = inp + cr + cc if cr > inp else inp
    return read, r.get("output_tokens") or 0


@probe("sessions")
def p_sessions(ctx: Ctx):
    rows = []
    for e in entities("ai-session"):
        d = jdata(e)
        t = parse_ts(d.get("started_at") or e.get("createdAt"))
        if not ctx.in_year(t) or (ctx.user_id and d.get("user_id") not in (None, ctx.user_id)):
            continue
        rows.append(d | {"_t": t})
    if not rows:
        return {"count": 0}
    models = collections.Counter(r.get("model") for r in rows if r.get("model"))
    projects = collections.Counter(r.get("project_name") for r in rows if r.get("project_name"))
    code = [r for r in rows if r.get("repository") or (r.get("project_name") or "").lower() not in
            ("nova", "nova-workspace", "one-shot execution", "", "vision-sessions")]
    harness = collections.defaultdict(lambda: {"sessions": 0, "read": 0, "written": 0, "models": collections.Counter()})
    total_read = total_written = 0
    for r in rows:
        rd, wr = session_tokens(r)
        total_read += rd
        total_written += wr
        h = harness[r.get("provider") or "other"]
        h["sessions"] += 1
        h["read"] += rd
        h["written"] += wr
        if r.get("model"):
            h["models"][r["model"]] += 1
    colours = provider_colours()
    harnesses = sorted(({"id": k, "name": HARNESS_NAMES.get(k, k.replace("-", " ").title()), "sessions": v["sessions"],
                         "color": colours.get(_key(k)) or colours.get(_key(HARNESS_NAMES.get(k))),
                         "tokensRead": v["read"], "tokensWritten": v["written"],
                         "topModels": v["models"].most_common(3)} for k, v in harness.items()),
                       key=lambda h: -h["sessions"])
    return {"count": len(rows), "codeSessions": len(code),
            "tokensRead": total_read, "tokensWritten": total_written,
            "tokensCoverage": sum(1 for r in rows if r.get("output_tokens")) / len(rows),
            "costUsd": round(sum(r.get("cost_usd") or 0 for r in rows), 2),
            "models": models.most_common(8), "harnesses": harnesses,
            "projects": projects.most_common(10),
            "first": min(r["_t"] for r in rows).isoformat()}


MEDIA = {"image": "images", "audio": "audio", "video": "videos"}


@probe("compute")
def p_compute(ctx: Ctx):
    caps, kinds, first, size = collections.Counter(), collections.Counter(), None, 0
    actors = collections.defaultdict(collections.Counter)
    gen_seconds = 0.0
    for e in entities("compute-job", page=250):
        d = jdata(e)
        t = parse_ts(d.get("queuedAt") or e.get("createdAt"))
        if not ctx.in_year(t) or d.get("status") != "Completed":
            continue
        if ctx.user_id and d.get("userId") not in (None, ctx.user_id):
            continue
        first = t if first is None or t < first else first
        cap = d.get("capability") or "other"
        caps[cap] += 1
        actors[d.get("owner_agent_id") or "unknown"][cap] += 1
        ct = (d.get("outputContentType") or "").split("/")[0]
        if cap != "ai-session" and ct in MEDIA:
            kinds[MEDIA[ct]] += 1
            size += d.get("outputSizeBytes") or 0
            gen_seconds += (d.get("durationMs") or 0) / 1000
    # name every actor: Agents by entity, plugins by entity, bare app ids as they are
    named = {}
    for slug in ("agent", "plugin"):
        try:
            for e in entities(slug):
                d = jdata(e)
                named[e["id"]] = {"name": e["name"], "kind": slug, "avatar": d.get("avatar") if slug == "agent" else None,
                                  "icon": d.get("icon") if slug == "plugin" else None,
                                  "color": d.get("color") if slug == "agent" else None}
                named[e["name"]] = named[e["id"]]
        except Unavailable:
            pass
    work = []
    for a, cnt in actors.items():
        meta = named.get(a) or {"name": a, "kind": "app" if a not in ("unknown", "direct-redcompute-api") else "other",
                                "avatar": None, "icon": None, "color": None}
        work.append({"id": a, **meta, "jobs": sum(cnt.values()), "byCapability": dict(cnt)})
    work.sort(key=lambda w: -w["jobs"])
    return {"capabilities": dict(caps), "media": dict(kinds), "mediaBytes": size, "work": work,
            "generationHours": round(gen_seconds / 3600, 1),
            "coverageFrom": first.isoformat() if first else None}


# --------------------------------------------------------------------------- the rest of Leaf

def count_in_year(ctx, type_slug, pred=None, date_key=None):
    n, first, items = 0, None, []
    for e in entities(type_slug):
        d = jdata(e)
        t = parse_ts(d.get(date_key) if date_key else None) or parse_ts(e.get("createdAt"))
        if not ctx.in_year(t) or (pred and not pred(e, d)):
            continue
        n += 1
        items.append((e, d, t))
        first = t if first is None or t < first else first
    return n, first, items


PERSONAL = re.compile(r"\b(wom[ae]n|girl|man|men|boy|person|people|face|portrait|body|nude|naked|lingerie|bikini|"
                      r"swim|bath|bed|sexy|breast|chest|cleavage|kiss|lover|selfie|nova|she|her|he|his|model|"
                      r"pose|outfit|wearing|dress|skirt|crop top|young|adult|teen|child|kid|hair|beaut\w*|"
                      r"slim|figure|humanoid|character art|thief|warrior|lady|maiden|elf|seductive)\b", re.I)
# Item art, icons, sprites and pipeline diagnostics: small subjects on flat backgrounds.
SMALL_ART = re.compile(r"\b(icons?|sprites?|items?|pixel|tokens?|masks?|diagnostics?|qualification\w*|inventory|"
                       r"isolated|white background|transparent|albedo|tileable|texture|logo|badge|emblem|crest)\b", re.I)
RUN_TEXT = ("final_prompt", "source_prompt", "agent_prompt", "refined_prompt", "refinement_prompt",
            "variation_prompt", "final_prompts", "refinement_context")


@probe("images")
def p_images(ctx: Ctx):
    """Safe, impersonal pictures from the year for the ribbon: landscapes, objects, scenes.
    Only sources that say they are safe, and only prompts that do not describe people.
    The Agent still looks at the final strip before anyone sees it."""
    per_source = {}
    # Image Studio outputs rarely carry their own prompt: the run holds it (and the workstream
    # name in its refinement context). Read the run, demand readable text, and skip edits of an
    # input picture, which may be a personal photo.
    runs = {}
    try:
        for e in entities("image-generation-run"):
            d = jdata(e)
            params = str(d.get("parameters") or "")
            edit = bool(d.get("source_asset") or d.get("source_output")) or "input_image" in params \
                or re.search(r"\b(edit|revamp|swap|inpaint|photo)\b", e.get("name") or "", re.I)
            text = " ".join(str(d.get(k) or "") for k in RUN_TEXT) + " " + (e.get("name") or "")
            runs[e["id"]] = {"edit": bool(edit), "nsfw": str(d.get("nsfw")).lower() == "true", "text": text}
    except Unavailable:
        pass

    def run_ok(d):
        r = runs.get(d.get("run"))
        if not r or r["edit"] or r["nsfw"]:
            return False
        own = " ".join(str(d.get(k) or "") for k in ("prompt", "final_prompt"))
        return (len(re.findall(r"[A-Za-z]{3,}", r["text"] + " " + own)) >= 4 and not PERSONAL.search(r["text"])
                and not SMALL_ART.search(r["text"]))

    sources = [("wallpaper-image", "asset", lambda d: True),
               ("image-generation-output", "asset", lambda d: str(d.get("nsfw")).lower() == "false"
                and d.get("status") == "completed" and d.get("media_type", "image") == "image" and run_ok(d))]
    # Big pictures only: sprite icons and item art read as clutter at ribbon size, so they are
    # never offered. Ambience's wallpapers (painted or photographed places) are the best source.
    for slug, key, ok in sources:
        try:
            for e in entities(slug):
                d = jdata(e)
                t = parse_ts(e.get("createdAt"))
                if not ctx.in_year(t) or not d.get(key) or not ok(d):
                    continue
                if str(d.get("confidential")).lower() == "true":
                    continue
                text = " ".join(str(d.get(k) or "") for k in ("prompt", "scene", "final_prompt", "name")) + " " + e["name"]
                if PERSONAL.search(text):
                    continue
                per_source.setdefault(slug, []).append({"asset": d[key], "date": t.date().isoformat(), "source": slug})
        except Unavailable:
            continue
    seen = {m["asset"] for lst in per_source.values() for m in lst}
    for w in wallpapers(ctx):
        if w["asset"] not in seen:
            per_source.setdefault("ambience", []).append({"asset": w["asset"], "date": w["date"], "source": "ambience"})
    # balance sources, then spread each across its own months: no single burst fills the strip
    out = []
    for slug, lst in per_source.items():
        lst.sort(key=lambda x: x["date"])
        k = min(12, len(lst))
        out.extend(lst[round(i * (len(lst) - 1) / max(k - 1, 1))] for i in range(k))
    out.sort(key=lambda x: x["date"])
    return {"count": sum(len(v) for v in per_source.values()), "candidates": out, "backdrops": backdrops(ctx)}


def backdrops(ctx: Ctx) -> list:
    """Wallpapers for the card's backdrop, as in Leaf's Cozy shell: the ones the person liked,
    then the ones applied most, newest first on a tie. Impersonal prompts only; the Agent looks."""
    out = sorted(wallpapers(ctx), key=lambda w: (w["liked"], w["applied"], w["date"]), reverse=True)
    return out[:6]


_WALLPAPERS = {}


def wallpapers(ctx: Ctx) -> list:
    """The year's Ambience wallpapers: landscape format, not disliked, impersonal prompt."""
    if ctx.year in _WALLPAPERS:
        return _WALLPAPERS[ctx.year]
    rows, offset = [], 0
    try:
        while True:
            page = api(f"/api/apps/ambience/wallpapers?limit=200&offset={offset}")
            rows.extend(page.get("wallpapers") or [])
            offset += 200
            if offset >= (page.get("total") or 0) or not page.get("wallpapers"):
                break
    except Unavailable:
        _WALLPAPERS[ctx.year] = []
        return []
    out = []
    for w in rows:
        t = parse_ts(w.get("acquiredAt") or w.get("generatedAt") or w.get("seenAt"))
        if not w.get("asset") or w.get("verdict") == "dislike" or (t and not ctx.in_year(t)):
            continue
        if PERSONAL.search(" ".join(str(w.get(k) or "") for k in ("prompt", "name", "rationale"))):
            continue
        if (w.get("width") or 16) < (w.get("height") or 9):
            continue  # a portrait-format picture does not frame the card
        out.append({"asset": w["asset"], "liked": w.get("verdict") == "like", "applied": w.get("appliedCount") or 0,
                    "date": t.date().isoformat() if t else ""})
    _WALLPAPERS[ctx.year] = out
    return out


@probe("releases")
def p_releases(ctx: Ctx):
    n, first, items = count_in_year(ctx, "release-publication",
                                    lambda e, d: d.get("state") == "completed" and d.get("mode", "real") == "real")
    ann, _, _ = count_in_year(ctx, "release-announcement")
    return {"nightlies": n, "announcements": ann, "first": first.isoformat() if first else None}


@probe("creative")
def p_creative(ctx: Ctx):
    out = {}
    for key, slug, pred in [
        ("imageStudioRuns", "image-generation-run", lambda e, d: d.get("status") == "completed"),
        ("spriteGenerations", "sprite-generation", lambda e, d: d.get("status") == "done"),
        ("spriteCharacters", "sprite-character", None),
        ("musicJobs", "music-job", lambda e, d: d.get("status") == "done"),
        ("musicCues", "music-cue", None),
        ("wallpapers", "wallpaper-image", None),
        ("photos", "photo", None),
        ("voices", "voice", None),
        ("roleplayStories", "roleplay-story", None),
        ("storyboardSessions", "storyboard-session", None),
        ("atlasGames", "atlas-game", None),
        ("coachingDays", "coaching-day", None),
        ("automations", "automation", None),
        ("skills", "agent-skill", None),
        ("repositories", "repository", None),
        ("redmatterScenes", "redmatter-scene", None),
        ("pages", "page", None),
    ]:
        try:
            n, first, _ = count_in_year(ctx, slug, pred)
            if n:
                out[key] = {"count": n, "first": first.isoformat()}
        except Unavailable:
            continue
    try:
        out["likes"] = {"count": api("/api/assets/verdicts?verdict=like&limit=1").get("total", 0)}
    except Unavailable:
        pass
    try:
        scores = [d.get("score") for e, d, t in count_in_year(ctx, "nova-score")[2] if isinstance(d.get("score"), (int, float))]
        if scores:
            out["coachScores"] = {"count": len(scores), "avg": round(sum(scores) / len(scores), 1), "best": max(scores)}
    except Unavailable:
        pass
    return out


@probe("reactions")
def p_reactions(ctx: Ctx):
    after, n, emoji, by = 0, 0, collections.Counter(), collections.Counter()
    while True:
        d = api(f"/api/streams/message-reactions/records?limit=1000&order=asc&after_id={after}")
        items = d.get("items", [])
        for r in items:
            data = json.loads(r["data"]) if isinstance(r.get("data"), str) else (r.get("data") or {})
            if data.get("action", "add") != "add" or not ctx.in_year(parse_ts(r.get("createdAt"))):
                continue
            e = data.get("emoji") or ""
            if "?" in e:  # mojibake from early Windows command lines
                continue
            n += 1
            emoji[e] += 1
            by[data.get("actor_type") or "unknown"] += 1
        if len(items) < 1000:
            break
        after = int(items[-1]["id"])
    return {"count": n, "top": emoji.most_common(5), "byActor": dict(by)}


@probe("discord")
def p_discord(ctx: Ctx):
    inbound = outbound = 0
    for e in entities("leaf-discord-delivery", page=1000):
        d = jdata(e)
        if not ctx.in_year(parse_ts(e.get("createdAt"))) or d.get("chunk_index", 0):
            continue
        if d.get("direction") == "inbound":
            inbound += 1
        elif d.get("direction") == "outbound":
            outbound += 1
    return {"inbound": inbound, "outbound": outbound}


@probe("journal")
def p_journal(ctx: Ctx):
    agent = (ctx.facts.get("identity") or {}).get("agent", {}).get("entityId")
    days_own = days_with = 0
    m = dt.date(ctx.year, 1, 1)
    while m <= ctx.end.date():
        q = f"/api/apps/nova/journal/days?month={m:%Y-%m}" + (f"&agent={agent}" if agent else "")
        for d in api(q).get("days", []):
            days_own += 1 if d.get("own") else 0
            days_with += 1 if d.get("withYou") else 0
        m = (m.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
    return {"agentDays": days_own, "togetherDays": days_with}


# --------------------------------------------------------------------------- git

CODE_EXT = {"cs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "c", "cc", "cpp", "h", "hpp", "java",
            "kt", "swift", "css", "scss", "html", "vue", "svelte", "sql", "ps1", "sh", "wgsl", "hlsl", "glsl", "lua",
            "gd", "razor", "xaml", "rb", "php", "dart", "zig"}
SKIP_PATH = re.compile(r"(^|/)(dist|build|vendor|node_modules|wwwroot/assets|third_party|generated|\.generated)/|"
                       r"\.min\.(js|css)$|\.g\.cs$|\.designer\.cs$", re.I)


def git(path, *args):
    r = subprocess.run(["git", "-C", path, *args], capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=300)
    return r.stdout if r.returncode == 0 else ""


@probe("git")
def p_git(ctx: Ctx, authors: list[str]):
    names = {a.lower() for a in authors if a}
    repos = []
    for e in entities("repository"):
        d = jdata(e)
        p = d.get("local_path")
        if p and os.path.isdir(p) and d.get("status", "active") != "deleted":
            repos.append((e["name"], p))
    commits, days, per_repo, hours = 0, collections.Counter(), collections.Counter(), collections.Counter()
    added = removed = 0
    first = None
    seen = set()
    for name, path in repos:
        log = git(path, "log", "HEAD", "--no-merges", f"--since={ctx.start.date()}", f"--until={ctx.end.isoformat()}",
                  "--format=@@%H|%an|%ae|%aI", "--numstat")
        sha = None
        for line in log.splitlines():
            if line.startswith("@@"):
                sha, an, ae, at = line[2:].split("|", 3)
                mine = an.lower() in names or ae.lower() in names
                if not mine or sha in seen:
                    sha = None
                    continue
                seen.add(sha)
                t = parse_ts(at)
                lt = ctx.local(t)
                commits += 1
                per_repo[name] += 1
                days[lt.date().isoformat()] += 1
                hours[lt.hour] += 1
                first = t if first is None or t < first else first
            elif sha and line.strip():
                parts = line.split("\t")
                ext = parts[-1].rsplit(".", 1)[-1].lower() if "." in parts[-1] else ""
                if len(parts) == 3 and parts[0].isdigit() and ext in CODE_EXT and not SKIP_PATH.search(parts[2]):
                    a, r = int(parts[0]), int(parts[1])
                    if a + r <= 3000:  # single-file walls are generated, vendored or imported
                        added += a
                        removed += r
    if not commits:
        return {"commits": 0, "repositoriesScanned": len(repos)}
    bd, bn = days.most_common(1)[0]
    return {"commits": commits, "activeDays": len(days), "repositories": len(per_repo),
            "repositoriesScanned": len(repos), "topRepos": per_repo.most_common(6),
            "linesAdded": added, "linesRemoved": removed, "busiestDay": {"date": bd, "commits": bn},
            "peakHour": hours.most_common(1)[0][0], "first": first.isoformat(),
            "daily": dict(sorted(days.items())),
            "months": dict(sorted(collections.Counter(d[:7] for d in days.elements()).items()))}


def git_authors(extra):
    out = list(extra or [])
    for key in ("user.name", "user.email"):
        try:
            v = subprocess.run(["git", "config", "--global", key], capture_output=True, text=True).stdout.strip()
            if v:
                out.append(v)
        except OSError:
            pass
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=NOW.year)
    ap.add_argument("--out", required=True)
    ap.add_argument("--tz", default=None, help="IANA zone for hours and days, e.g. Europe/Zurich")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--author", action="append", help="extra git author name or email (repeatable)")
    ap.add_argument("--skip-history", action="store_true", help="skip the per-message scan (fast draft)")
    ap.add_argument("--skip-git", action="store_true")
    args = ap.parse_args()

    ctx = Ctx(args.year, args.tz)
    t0 = time.time()
    f = ctx.facts
    f["identity"] = p_identity(ctx)
    for name, fn in [("discussions", p_discussions), ("sessions", p_sessions), ("images", p_images),
                     ("releases", p_releases), ("creative", p_creative), ("reactions", p_reactions),
                     ("discord", p_discord), ("journal", p_journal), ("compute", p_compute)]:
        print(f"· {name}", file=sys.stderr, flush=True)
        f[name] = fn(ctx)
    if not args.skip_history:
        print("· conversation (per-message scan)", file=sys.stderr, flush=True)
        f["conversation"] = p_conversation(ctx, args.workers)
    if not args.skip_git:
        print("· git", file=sys.stderr, flush=True)
        f["git"] = p_git(ctx, git_authors(args.author))
    f.pop("_discussion_rows", None)
    doc = {"schema": "leaf.year-in-review.facts/1", "year": args.year,
           "window": {"from": ctx.start.isoformat(), "to": ctx.end.isoformat()},
           "generatedAt": NOW.isoformat(), "timeZone": args.tz, "seconds": round(time.time() - t0, 1),
           "sources": sources, "facts": f}
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1, default=str)
    print(json.dumps({k: v["status"] for k, v in sources.items()}), file=sys.stderr)


if __name__ == "__main__":
    main()
