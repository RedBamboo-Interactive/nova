#!/usr/bin/env python3
"""Turn facts.json into story.json: the hero, the tiles, the rhythm and the persona.

Deterministic and conservative. Every candidate passes a floor before it can appear, so a
light user never sees a zero, a "1 commit" or a failure count; a heavy user is never shown
a number that only measures cost. The Agent edits the words in story.json (title line,
persona line, captions, language) before rendering; the numbers stay as composed.

    python compose.py facts.json story.json [--lang en|fr] [--show-cost] [--exclude id ...]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kinds import KINDS  # noqa: E402

# The fixed card: same slots for everyone, each with stand-ins in order.
SLOTS = [
    ("hero", ["streak", "days", "messages", "discussions"]),
    ("talk", ["messages", "words", "discussions", "voice_messages", "reactions"]),
    ("build", ["commits", "code_sessions", "nightlies", "automations", "skills", "sessions"]),
    ("make", ["images", "videos", "sprites", "audio", "music", "likes"]),
    ("ai", ["tokens", "sessions", "code_sessions", "agent_words"]),
]
SLOT_MIN = {"hero": {"streak": 7, "days": 7}}  # the big number has to be worth the size
RESERVE = ["games", "roleplay", "coaching", "discord", "agent_words", "words", "days", "sessions", "likes",
           "nightlies", "videos", "audio", "reactions", "skills", "automations"]
CAP_ICONS = {"ai-session": "chat-circle-dots", "image-gen": "image", "tts": "microphone", "stt": "ear",
             "music-gen": "music-notes", "workflow": "flow-arrow", "automation": "clock-countdown"}
CAP_LABELS = {
    "en": {"ai-session": "conversation turns", "image-gen": "images", "tts": "voice lines", "stt": "transcriptions",
           "music-gen": "music", "workflow": "workflows", "automation": "automations"},
    "fr": {"ai-session": "tours de parole", "image-gen": "images", "tts": "répliques vocales", "stt": "transcriptions",
           "music-gen": "musique", "workflow": "workflows", "automation": "automatisations"},
}

NOVEL_WORDS = 90_000          # a typical novel
PAGE_WORDS = 300              # a typical printed page
WAR_AND_PEACE = 587_000

MONTHS = {"en": "January February March April May June July August September October November December".split(),
          "fr": "janvier février mars avril mai juin juillet août septembre octobre novembre décembre".split()}
WEEKDAYS_FR = {"Monday": "lundi", "Tuesday": "mardi", "Wednesday": "mercredi", "Thursday": "jeudi",
               "Friday": "vendredi", "Saturday": "samedi", "Sunday": "dimanche"}

T = {  # labels; the Agent may rewrite any of them in story.json
    "en": {
        "messages": "messages you sent", "words": "words you wrote", "days": "days together",
        "streak": "longest day streak", "tokens": "tokens processed", "tokens_sub": "{n} written", "discussions": "conversations", "commits": "commits landed",
        "lines": "lines of code", "sessions": "AI work sessions", "code_sessions": "coding sessions",
        "images": "images made", "videos": "videos rendered", "audio": "voice & music clips",
        "nightlies": "Nightlies shipped", "sprites": "sprite animations",
        "music": "music cues built", "games": "games on your map", "coaching": "mornings coached",
        "automations": "automations running", "skills": "skills taught", "repos": "projects touched",
        "reactions": "reactions", "discord": "Discord replies", "agent_words": "words from {agent}",
        "roleplay": "stories told", "likes": "pictures you loved", "voice_messages": "voice messages",
        "live_days": "LIVE days",
        "since": "since {date}", "novels": "≈ {n} novels", "pages": "≈ {n} pages",
        "wap": "≈ {n}× War and Peace", "peak_day": "Busiest day: {date}", "longest": "{n} days, ending {date}",
        "first_day": "first message {date}",
    },
    "fr": {
        "messages": "messages envoyés", "words": "mots écrits", "days": "jours ensemble",
        "streak": "plus longue série de jours", "tokens": "tokens traités", "tokens_sub": "{n} écrits", "discussions": "conversations", "commits": "commits livrés",
        "lines": "lignes de code", "sessions": "sessions de travail IA", "code_sessions": "sessions de code",
        "images": "images créées", "videos": "vidéos rendues", "audio": "clips voix et musique",
        "nightlies": "Nightlies publiées", "sprites": "animations de sprites",
        "music": "pistes musicales", "games": "jeux sur ta carte", "coaching": "matins coachés",
        "automations": "automatisations", "skills": "skills enseignées", "repos": "projets touchés",
        "reactions": "réactions", "discord": "réponses sur Discord", "agent_words": "mots de {agent}",
        "roleplay": "histoires racontées", "likes": "images adorées", "voice_messages": "messages vocaux",
        "live_days": "jours LIVE",
        "since": "depuis le {date}", "novels": "≈ {n} romans", "pages": "≈ {n} pages",
        "wap": "≈ {n}× Guerre et Paix", "peak_day": "Jour record : {date}", "longest": "{n} jours, jusqu’au {date}",
        "first_day": "premier message le {date}",
    },
}

PERSONAS = {
    "en": {
        "builder": ("The Builder", "You shipped more than you talked about shipping."),
        "companion": ("The Confidant", "Most of your year was a conversation."),
        "creator": ("The Studio", "You made things people can see and hear."),
        "storyteller": ("The Storyteller", "You built worlds and walked into them."),
        "conductor": ("The Conductor", "Leaf kept playing while you slept."),
        "explorer": ("The Explorer", "You opened more doors than most."),
        "polymath": ("The Polymath", "You built it, talked to it, and made things with it."),
        "newcomer": ("The Newcomer", "A short year, and a good start."),
    },
    "fr": {
        "builder": ("Le Bâtisseur", "Tu as livré plus que tu n’en as parlé."),
        "companion": ("Le Confident", "Ton année, c’était surtout une conversation."),
        "creator": ("Le Studio", "Tu as fabriqué des choses qu’on voit et qu’on entend."),
        "storyteller": ("Le Conteur", "Tu as bâti des mondes, puis tu y es entré."),
        "conductor": ("Le Chef d’orchestre", "Leaf a continué de jouer pendant ton sommeil."),
        "explorer": ("L’Explorateur", "Tu as ouvert plus de portes que la plupart."),
        "polymath": ("Le Touche-à-tout", "Tu l’as construit, tu lui as parlé, tu as créé avec."),
        "newcomer": ("Le Nouveau", "Une année courte, et un beau départ."),
    },
}


def g(d, *path, default=None):
    for p in path:
        if not isinstance(d, dict):
            return default
        d = d.get(p)
    return default if d is None else d


def fmt_date(iso, lang):
    if not iso:
        return ""
    d = dt.date.fromisoformat(str(iso)[:10])
    m = MONTHS[lang][d.month - 1]
    return f"{d.day} {m}" if lang == "fr" else f"{m[:3]} {d.day}"


def fmt_month(iso, lang):
    d = dt.date.fromisoformat(str(iso)[:7] + "-01")
    return MONTHS[lang][d.month - 1]


def compact(n: float, lang: str) -> str:
    """12,480 → '12,480'; 1,234,567 → '1.2M'. Never rounds a small number away."""
    sep = " " if lang == "fr" else ","
    if n >= 1_000_000_000:
        s = f"{n / 1_000_000_000:.0f}" + (" Md" if lang == "fr" else "B") if n >= 10_000_000_000 else             f"{n / 1_000_000_000:.1f}" + (" Md" if lang == "fr" else "B")
        return s.replace(".", ",") if lang == "fr" else s
    if n >= 10_000_000:
        s = f"{n / 1_000_000:.0f}M"
    elif n >= 1_000_000:
        s = f"{n / 1_000_000:.1f}M"
    else:
        s = f"{int(round(n)):,}".replace(",", sep)
    return s.replace(".", ",") if lang == "fr" and "M" in s else s


def pretty_model(m: str) -> str:
    """claude-opus-4-6[1m] → Opus 4.6, gpt-5.6-sol → GPT-5.6 Sol, meta/muse-spark-20260615 → Muse Spark."""
    m = re.sub(r"\[.*?\]", "", m.split("/")[-1])
    m = re.sub(r"-\d{8}$", "", m)
    if m.startswith("claude-"):
        parts = m[7:].split("-")
        name = [p for p in parts if not p.isdigit()]
        ver = ".".join(p for p in parts if p.isdigit())
        return " ".join(x.title() for x in name) + (f" {ver}" if ver else "")
    if m.startswith("gpt-"):
        head, *rest = m[4:].split("-")
        return "GPT-" + head + "".join(" " + r.title() for r in rest)
    return " ".join(x[:1].upper() + x[1:] for x in m.replace("_", "-").split("-"))


def _ratio(scores: dict) -> float:
    top = sorted(scores.values(), reverse=True)
    return top[0] / top[1] if len(top) > 1 and top[1] else 99.0


def build(facts: dict, lang: str, show_cost: bool, exclude: set[str], overrides: dict | None = None,
          display_name: str | None = None):
    F = facts["facts"]
    L = T[lang]
    year = facts["year"]
    agent = g(F, "identity", "agent", "name") or "your Agent"
    window_start = dt.date(year, 1, 1)
    cands = []

    def add(cid, cat, value, label, floor, weight=1.0, sub=None, since=None, fmt=None):
        """A candidate appears only above its floor. Its score grows with how far above.
        Floors shrink for people who arrived late in the year, never below 3."""
        floor = max(3, round(floor * floor_scale)) if floor > 3 else floor
        if cid in exclude or value is None or value < floor:
            return
        sub_parts = [sub] if sub else []
        if since:
            d = dt.date.fromisoformat(str(since)[:10])
            if (d - window_start).days > 45:  # a partial-year source says so, never pretends
                sub_parts.append(L["since"].format(date=fmt_date(since, lang)))
        score = weight * (1 + math.log10(max(value, 1) / max(floor, 1)))
        cands.append({"id": cid, "category": cat, "value": value,
                      "display": fmt(value) if fmt else compact(value, lang),
                      "label": label.format(agent=agent), "sub": " · ".join(p for p in sub_parts if p),
                      "score": round(score, 3)})

    conv = F.get("conversation") or {}
    disc = F.get("discussions") or {}
    gitf = F.get("git") or {}
    ses = F.get("sessions") or {}
    # the first day with Leaf: first message, discussion or AI session, whichever came first
    first_day = min([x for x in [conv.get("firstDay"), (disc.get("first") or "")[:10], (ses.get("first") or "")[:10]] if x]
                    or [None])
    # A year *with Leaf* starts on that day: commits made in registered repositories before it
    # are the person's work, but not their Leaf year, so they leave the count and the timeline.
    if first_day and gitf.get("daily"):
        gd = {d: n for d, n in gitf["daily"].items() if d >= first_day}
        gitf = dict(gitf, daily=gd, commits=sum(gd.values()), activeDays=len(gd))
    first_seen = first_day or min([d for d in [conv.get("firstDay"), (gitf.get("first") or "")[:10]] if d]
                                  or [f"{year}-01-01"])
    days_in = (min(dt.date.fromisoformat(facts["window"]["to"][:10]), dt.date(year, 12, 31))
               - dt.date.fromisoformat(first_seen)).days + 1
    floor_scale = min(1.0, max(0.25, days_in / 180))

    ses = F.get("sessions") or {}
    comp = F.get("compute") or {}
    cre = F.get("creative") or {}
    med = comp.get("media") or {}

    # --- conversation
    um = conv.get("userMessages") or 0
    uw = conv.get("userWords") or 0
    add("messages", "companion", um, L["messages"], 25, 1.3)
    words_sub = None
    if uw >= NOVEL_WORDS:
        words_sub = L["novels"].format(n=compact(round(uw / NOVEL_WORDS, 1) if uw < 10 * NOVEL_WORDS else round(uw / NOVEL_WORDS), lang))
    elif uw >= 10 * PAGE_WORDS:
        words_sub = L["pages"].format(n=compact(uw // PAGE_WORDS, lang))
    add("words", "companion", uw, L["words"], 500, 1.1, sub=words_sub)
    aw = conv.get("agentWords") or 0
    add("agent_words", "companion", aw, L["agent_words"], 5000, 0.8,
        sub=L["wap"].format(n=round(aw / WAR_AND_PEACE, 1)) if aw >= WAR_AND_PEACE else None)
    add("days", "companion", conv.get("activeDays") or 0, L["days"], 5, 1.25)
    st = conv.get("longestStreak") or {}
    still = st.get("end") and st.get("end") >= facts["window"]["to"][:10]
    streak_sub = None
    if st.get("days"):
        streak_sub = f"{fmt_date(st.get('start'), lang)} → " + (
            ("aujourd’hui · toujours en cours" if lang == "fr" else "today · still going") if still else fmt_date(st.get("end"), lang))
    add("streak", "companion", st.get("days") or 0, L["streak"], 4, 1.2, sub=streak_sub)
    add("discussions", "companion", disc.get("count") or 0, L["discussions"], 5, 0.9, since=disc.get("first"))
    add("voice_messages", "companion", conv.get("voiceMessages") or 0, L["voice_messages"], 10, 0.9)

    # --- building
    add("commits", "builder", gitf.get("commits") or 0, L["commits"], 10, 1.3,
        sub=f"{gitf.get('repositories')} {'projets' if lang == 'fr' else 'projects'}" if (gitf.get("repositories") or 0) >= 2 else None)
    add("lines", "builder", gitf.get("linesAdded") or 0, L["lines"], 1000, 0.75)
    add("code_sessions", "builder", ses.get("codeSessions") or 0, L["code_sessions"], 10, 1.0)
    add("sessions", "conductor", ses.get("count") or 0, L["sessions"], 20, 0.8, since=ses.get("first"))
    tok = (ses.get("tokensRead") or 0) + (ses.get("tokensWritten") or 0)
    add("tokens", "conductor", tok, L["tokens"], 100_000, 0.9,
        sub=L["tokens_sub"].format(n=compact(ses.get("tokensWritten") or 0, lang)) if ses.get("tokensWritten") else None)
    add("nightlies", "builder", g(F, "releases", "nightlies", default=0), L["nightlies"], 3, 1.1,
        since=g(F, "releases", "first"))

    # --- creating
    add("images", "creator", med.get("images") or 0, L["images"], 10, 1.15, since=comp.get("coverageFrom"))
    add("videos", "creator", med.get("videos") or 0, L["videos"], 5, 1.05, since=comp.get("coverageFrom"))
    add("audio", "creator", med.get("audio") or 0, L["audio"], 10, 0.9, since=comp.get("coverageFrom"))
    add("sprites", "creator", g(cre, "spriteGenerations", "count", default=0), L["sprites"], 5, 0.95,
        since=g(cre, "spriteGenerations", "first"))
    add("music", "creator", g(cre, "musicCues", "count", default=0), L["music"], 3, 0.9, since=g(cre, "musicCues", "first"))
    add("likes", "creator", g(cre, "likes", "count", default=0), L["likes"], 5, 0.7)

    # --- worlds & life
    add("roleplay", "storyteller", g(cre, "roleplayStories", "count", default=0)
        + g(cre, "storyboardSessions", "count", default=0), L["roleplay"], 3, 1.0)
    add("games", "explorer", g(cre, "atlasGames", "count", default=0), L["games"], 10, 0.85, since=g(cre, "atlasGames", "first"))
    add("coaching", "companion", g(cre, "coachingDays", "count", default=0), L["coaching"], 7, 0.9, since=g(cre, "coachingDays", "first"))
    add("automations", "conductor", g(cre, "automations", "count", default=0), L["automations"], 3, 0.8)
    add("skills", "conductor", g(cre, "skills", "count", default=0), L["skills"], 3, 0.6)
    add("discord", "explorer", g(F, "discord", "outbound", default=0), L["discord"], 10, 0.8)
    add("reactions", "companion", g(F, "reactions", "count", default=0), L["reactions"], 15, 0.6)

    # cost is opt-in only: for many people it is the least fun number of the year
    if show_cost and ses.get("costUsd"):
        add("cost", "builder", ses["costUsd"], "API-equivalent spend", 1, 0.3, fmt=lambda v: f"${compact(v, lang)}")

    cands.sort(key=lambda c: -c["score"])

    # --- persona: share of score by category, with a newcomer guard
    # persona: the two strongest numbers of each category. Talking is what everyone does in
    # Leaf, so it counts a little less: the persona should name what makes this year theirs.
    by_cat = {}
    for c in cands:
        by_cat.setdefault(c["category"], []).append(c["score"])
    cat_score = {k: sum(sorted(v, reverse=True)[:2]) * (0.8 if k == "companion" else 1.0) for k, v in by_cat.items()}
    if days_in < 75:
        persona_key = "newcomer"
    elif sum(v >= 0.85 * max(cat_score.values()) for v in cat_score.values()) >= 3:
        # no single lead: strong everywhere is a polymath, light everywhere an explorer
        persona_key = "polymath" if max(cat_score.values()) >= 6 else "explorer"
    else:
        persona_key = max(cat_score, key=cat_score.get) if cat_score else "explorer"
    pname, pline = PERSONAS[lang][persona_key]

    # --- fixed slots: every card has the same four, in the same order. Each slot has an
    # ordered chain of stand-ins; when a value is under its floor the next one takes the seat,
    # then the shared reserve. We prepare more than we show.
    by_id = {c["id"]: c for c in cands}
    used, slots = set(), []
    for slot, chain in SLOTS:
        pick = next((by_id[i] for i in chain if i in by_id and i not in used
                     and by_id[i]["value"] >= SLOT_MIN.get(slot, {}).get(i, 0)), None)
        if pick is None:
            pick = next((c for c in cands if c["id"] not in used and c["id"] in RESERVE), None)
        if pick is not None:
            used.add(pick["id"])
            slots.append(dict(pick, slot=slot))
    hero = slots[0] if slots else None
    tiles = slots[1:]

    # --- chart 1, kinds of work, with its stand-ins: hours of the day, then weekdays
    charts = []
    kinds_raw = dict(conv.get("kinds") or {})
    if overrides:
        for row in conv.get("byDiscussion") or []:
            k = overrides.get(row["id"])
            if k:
                for kk, n in (row.get("kinds") or {}).items():
                    kinds_raw[kk] = kinds_raw.get(kk, 0) - n
                kinds_raw[k] = kinds_raw.get(k, 0) + row["userMessages"]
    total = sum(v for k, v in kinds_raw.items() if k != "unsorted" and v > 0)
    slices = [{"id": k, "label": (fr if lang == "fr" else en), "icon": icon, "value": kinds_raw.get(k, 0),
               "share": round(kinds_raw.get(k, 0) / total, 4) if total else 0}
              for k, en, fr, icon in KINDS if kinds_raw.get(k, 0) > 0]
    big = [x for x in slices if x["share"] >= 0.04]
    if total >= 30 and len(big) >= 2:
        small = sum(x["value"] for x in slices if x["share"] < 0.04)
        charts.append({"slot": "kinds", "kind": "donut",
                       "title": "Où est allé ton temps" if lang == "fr" else "Where your time went",
                       "unit": "messages", "slices": big, "rest": small, "total": total})
    elif um >= 30 and conv.get("hours"):
        charts.append({"slot": "kinds", "kind": "hours", "title": "Tes heures" if lang == "fr" else "Your hours",
                       "values": [conv["hours"].get(str(h), 0) for h in range(24)]})
    elif um >= 15 and conv.get("weekdays"):
        order = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split()
        charts.append({"slot": "kinds", "kind": "weekdays", "title": "Ta semaine" if lang == "fr" else "Your week",
                       "labels": [w[:3] if lang == "en" else WEEKDAYS_FR[w][:3] for w in order],
                       "values": [conv["weekdays"].get(w, 0) for w in order]})

    # --- chart 2, who did the work: completed jobs per Agent, apps grouped; stand-in: what
    # the main Agent did, by kind of job
    work = (comp.get("work") or [])
    agents_rows, apps_total = [], 0
    for w in work:
        if w.get("kind") == "agent":
            agents_rows.append({"name": w["name"], "avatar": w.get("avatar"), "color": w.get("color"), "value": w["jobs"]})
        elif w.get("kind") in ("plugin", "app"):
            apps_total += w["jobs"]
    merged = {}
    for r in agents_rows:  # an Agent can appear by id and by name
        m = merged.setdefault(r["name"], dict(r, value=0))
        m["value"] += r["value"]
        m["avatar"] = m.get("avatar") or r.get("avatar")
        m["color"] = m.get("color") or r.get("color")
    rows = sorted(merged.values(), key=lambda r: -r["value"])
    if apps_total:
        rows.append({"name": "Leaf apps" if lang == "en" else "Apps Leaf", "avatar": None, "icon": "leaf",
                     "leafApps": True, "value": apps_total})
        rows.sort(key=lambda r: -r["value"])
    jobs_total = sum(r["value"] for r in rows)
    visible = [r for r in rows if r["value"] >= max(10, 0.005 * jobs_total)]
    if len(visible) >= 2 and jobs_total >= 20:
        charts.append({"slot": "work", "kind": "agents", "title": "Agents préférés" if lang == "fr" else "Favourite agents",
                       "unit": "jobs" if lang == "en" else "tâches", "rows": visible[:6],
                       "since": comp.get("coverageFrom")})
    else:
        main_agent = next((w for w in work if w.get("kind") == "agent"), None)
        if main_agent and main_agent["jobs"] >= 20:
            names = CAP_LABELS[lang]
            rows = sorted(({"name": names.get(k, k), "value": v, "icon": CAP_ICONS.get(k, "sparkle")}
                           for k, v in main_agent["byCapability"].items()
                           if v >= 3), key=lambda r: -r["value"])
            if len(rows) >= 2:
                charts.append({"slot": "work", "kind": "agent-kinds",
                               "title": (f"Ce qu’a fait {main_agent['name']}" if lang == "fr" else f"What {main_agent['name']} did"),
                               "unit": "", "rows": rows[:5], "since": comp.get("coverageFrom")})

    # --- chart 3, favourite harnesses: sessions per harness, its favourite models, its tokens
    hs = [h for h in (ses.get("harnesses") or []) if h["sessions"] >= 5]
    if hs:
        charts.append({"slot": "harnesses", "kind": "harnesses",
                       "title": "Harnais préférés" if lang == "fr" else "Favourite harnesses",
                       "unit": "sessions", "rows": [{"name": h["name"], "value": h["sessions"], "color": h.get("color"),
                                                     "id": h.get("id"),
                                                     "models": [pretty_model(m) for m, n in h["topModels"][:2] if n >= 3],
                                                     "tokens": compact(h["tokensRead"] + h["tokensWritten"], lang)
                                                     if h["tokensRead"] + h["tokensWritten"] >= 1_000_000 else None}
                                                    for h in hs[:4]]})

    # the second chart seat never stays empty while a true stand-in exists
    if len([c for c in charts if c["slot"] in ("kinds", "work")]) == 1 and charts[0]["kind"] == "donut":
        if um >= 30 and conv.get("hours"):
            charts.append({"slot": "work", "kind": "hours", "title": "Tes heures" if lang == "fr" else "Your hours",
                           "values": [conv["hours"].get(str(h), 0) for h in range(24)]})
        elif um >= 15 and conv.get("weekdays"):
            order = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split()
            charts.append({"slot": "work", "kind": "weekdays", "title": "Ta semaine" if lang == "fr" else "Your week",
                           "labels": [w[:3] if lang == "en" else WEEKDAYS_FR[w][:3] for w in order],
                           "values": [conv["weekdays"].get(w, 0) for w in order]})

    # --- rhythm: a daily calendar when there is one, monthly bars otherwise
    daily = {}
    for src in (conv.get("daily") or {}, gitf.get("daily") or {}):
        for d, n in src.items():
            daily[d] = daily.get(d, 0) + n
    rhythm = {"kind": "calendar" if len(daily) >= 20 else "months", "daily": daily,
              "months": conv.get("months") or gitf.get("months") or disc.get("byMonth") or {}}

    # --- little truths: soft facts that are always flattering, picked only when real
    notes = []
    if conv.get("peakHour") is not None and um >= 50:
        h = int(conv["peakHour"])
        notes.append({"id": "peak_hour", "text": (f"Ton heure : {h} h" if lang == "fr" else f"Your hour: {h:02d}:00"),
                      "detail": ("oiseau de nuit" if lang == "fr" else "night owl") if (conv.get("nightShare") or 0) >= 0.2
                      else (("lève-tôt" if lang == "fr" else "early riser") if h <= 8 else None)})
    if conv.get("topWeekday") and um >= 50:
        wd = conv["topWeekday"]
        notes.append({"id": "weekday", "text": (f"Ton jour : le {WEEKDAYS_FR.get(wd, wd)}" if lang == "fr" else f"Your day: {wd}")})
    if conv.get("busiestDay") and (conv["busiestDay"].get("messages") or 0) >= 20:
        b = conv["busiestDay"]
        notes.append({"id": "busiest", "text": L["peak_day"].format(date=fmt_date(b["date"], lang)),
                      "detail": f"{b['messages']} messages"})
    if conv.get("topMonth") and um >= 100:
        notes.append({"id": "month", "text": ("Ton mois : " if lang == "fr" else "Your month: ") + fmt_month(conv["topMonth"], lang)})
    langs = conv.get("languages") or {}
    if (langs.get("fr") or 0) >= 20 and (langs.get("en") or 0) >= 20:
        notes.append({"id": "bilingual", "text": "Bilingue" if lang == "fr" else "Bilingual",
                      "detail": "français · English"})
    emo = conv.get("topEmoji") or g(F, "reactions", "top") or []
    if emo and emo[0][1] >= 5:
        notes.append({"id": "emoji", "text": ("Ton emoji : " if lang == "fr" else "Your emoji: ") + emo[0][0]})

    return {
        "schema": "leaf.year-in-review.story/1", "year": year, "lang": lang,
        # the card names the person by the name they use on Discord, never their account name
        "person": {"name": display_name}, "agent": g(F, "identity", "agent", default={}),
        "title": f"{year}",
        "kicker": "Leaf · bilan de l'année" if lang == "fr" else "Leaf · Year in review",
        "headline": None,  # the Agent writes one line in its own voice before rendering
        "persona": {"key": persona_key, "name": pname, "line": pline},
        "hero": hero, "tiles": tiles, "charts": charts, "notes": notes[:4], "rhythm": rhythm,
        "mosaic": (g(F, "images", "candidates", default=[]) or []) if "images" not in exclude else [],
        "backdrop": ((g(F, "images", "backdrops", default=[]) or [None])[0]) if "images" not in exclude else None,
        "backdrops": (g(F, "images", "backdrops", default=[]) or []) if "images" not in exclude else [],
        "since": first_day,
        "thin": len(cands) < 4,
        "candidates": cands,  # the full ranked pool, for the Agent to swap tiles by id
        "footer": "made with Leaf" if lang == "en" else "fait avec Leaf",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("facts")
    ap.add_argument("out")
    ap.add_argument("--lang", default="en", choices=sorted(T))
    ap.add_argument("--show-cost", action="store_true")
    ap.add_argument("--exclude", nargs="*", default=[])
    ap.add_argument("--name", help="the name the person uses on Discord; the card never shows their account name")
    ap.add_argument("--kinds", help="JSON {discussion id: kind} written by the Agent after reviewing unsorted titles")
    a = ap.parse_args()
    facts = json.load(open(a.facts, encoding="utf-8"))
    overrides = json.load(open(a.kinds, encoding="utf-8")) if a.kinds else None
    story = build(facts, a.lang, a.show_cost, set(a.exclude), overrides, (a.name or "").strip() or None)
    json.dump(story, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"persona={story['persona']['name']} hero={story['hero'] and story['hero']['id']} "
          f"tiles={[t['id'] for t in story['tiles']]} charts={[c['kind'] for c in story['charts']]} "
          f"pool={len(story['candidates'])}")


if __name__ == "__main__":
    main()
