---
name: leaf-year-in-review
description: "Make a person's year with Leaf into one elegant, shareable 4:5 image for Discord, drawn in Leaf's Cozy look: two glass panels over their own wallpaper, four big safe pictures from their year, five numbers, three thin rings (kinds of work, favourite Agents, favourite harnesses) and their daily timeline. Real metrics only, no zeros or weak counts, their Discord name instead of their real name, safe for work, nothing confidential. Use when someone asks for their year in review, retrospective, wrapped, recap, 'my year with Leaf' or '<Agent> wrapped', for any year or 'so far', or asks how to get, make or share one."
---

# Leaf year in review

A year in review is a gift, not a report. It has to be true, it has to feel like *their* year,
and it has to look good enough that they want to post it. Every number on it is real and
checked; every number that would sting is replaced before anyone sees it. It shows nothing they
would not show a room full of strangers.

## How people get it

This Skill ships with Nova, so every Leaf installation has it in its Skill library after the
Nightly that carries it. Nobody has to install anything. When someone asks how to get theirs,
tell them:

1. Ask your Agent: "make my Leaf year in review" (or "my 2026 wrapped", in any language).
2. The Agent attaches this Skill to the discussion. Depending on its settings it may first ask;
   approve the card that appears in the discussion. A person can also attach it themselves from
   the discussion's Skills, or add it to the Agent's Skills to keep it on every discussion.
3. The Agent asks one question (the name to show, see below), works for a few minutes, and
   shows the image in the chat.

When you are that Agent and this Skill is not attached yet, attach it to the current
discussion (`POST /api/apps/nova/discussions/{id}/skills` with `{"skill": "leaf-year-in-review"}`,
your execution bearer). If that becomes a request, tell them in one line to approve the card.

## What it needs

Work in your scratch folder. The scripts are in this Skill's `scripts/` folder (in an attached
package: `<scratch>/attached-skills/leaf-year-in-review/scripts/`).

- **Python 3.10 or newer**, standard library only. Check `python --version` (or `py -3
  --version` on Windows). If there is none, say so plainly and offer to install it with their
  approval (`winget install -e --id Python.Python.3.12` on Windows); never install silently.
- **A renderer**: Microsoft Edge or Google Chrome already on the machine (Edge ships with
  Windows), used headless. Python Playwright is used instead when it is installed. Set
  `LEAF_YIR_BROWSER=<path>` when the browser is somewhere unusual.
- **Optional**: Pillow makes pictures smaller inside the HTML; network access to jsDelivr gives
  Leaf's own fonts (Lora, Inter) and icons. Without them the card still renders.
- The scripts read only loopback RedLeaf with your `REDLEAF_EXECUTION_TOKEN`, and refuse any
  other origin. The token never goes anywhere else.

## The name on the card

The card shows the name they use **on Discord**, never their real or account name. Leaf does
not store Discord names, so look before you ask: when the request comes from a Discord
conversation, use the display name Discord shows for them there; otherwise check your own memory
and notes about them (you may well know it already). Ask only when you truly do not know: "What
name should the card show, the one you use on Discord?" Pass it to compose as `--name`. Without a name the header shows only
"with <Agent>". Never put their account name, email or avatar on the card.

## 1. Collect (facts, no opinions)

```
python scripts/collect.py --year 2026 --tz <their IANA zone> --out facts.json
```

Say before starting that it takes a few minutes: it reads every discussion's history. It also
reads `git log HEAD` of registered repositories, filtered to their git name and emails (add
`--author "<name or email>"` for another identity). Each probe is optional and lands in
`sources` as ok, unavailable or error: someone without Code, Discord or Image Studio simply has
no such facts. `--skip-history` gives a fast draft without words, streaks, kinds or timeline.

The year runs from their **first day with Leaf** (first message, discussion or AI session).
Commits made before it are their work but not their Leaf year, so they are left out. What each
number means and where it comes from is in `references/metrics.md`.

## 2. Review the kinds of work

The six kinds are fixed for everyone: Code & building, Games, Images & music, Stories &
roleplay, Everyday life, Questions & learning. Each typed message is sorted by its own words;
the discussion title is the fallback. Look at `facts.conversation.kinds`. When `unsorted` is
more than about a tenth, or a share looks wrong, read `facts.conversation.byDiscussion`
(largest first) and write `kinds.json`, `{"<discussion id>": "<kind id>"}`, for discussions
whose title clearly says what they were. Confidential discussions arrive without a title: leave
them to the per-message count. Titles stay in scratch; they never reach the card.

## 3. Compose

```
python scripts/compose.py facts.json story.json --name "<Discord name>" --lang <en|fr> [--kinds kinds.json]
```

- **Five stats:** the big number (longest day streak; then active days, then messages), then
  talking, building, making and the AI band (tokens processed, sessions). Each seat holds an
  ordered list of stand-ins: when a value is too low to be proud of, the next one takes it.
- **Floors, never zeros.** A number exists only above its floor, which shrinks for people who
  arrived late in the year (never below 3). No "0 images", no "1 commit", no "you never…".
- **Three rings, the breakdown written inside them:** where their time went (typed messages by
  kind), favourite Agents (completed jobs per Agent, Leaf's own apps as one line), favourite
  harnesses (AI sessions per harness). Under 5 % merges into "N more". A ring with too little
  behind it gives its seat to a stand-in (their hours, their week).
- **Partial sources say so** ("since Jun 16"). **Never shown:** cost unless they ask
  (`--show-cost`), failures, unread or pending counts, comparisons with other people, health,
  money, location, other people's names, discussion titles, project or repository names.
- The persona comes from where their year leans: Builder, Confidant, Studio, Storyteller,
  Conductor; Polymath when three or more areas are strong and close, Explorer when close but
  light, Newcomer for under ten weeks.
- When nothing survives, do not render: tell them warmly their year is just starting and offer
  to make it in a few weeks.

## 4. Safe for work: look at every picture

The card will be posted where colleagues, friends and strangers see it. The probes only offer
wallpapers and Image Studio outputs that are marked safe and not confidential, whose prompt is
readable and describes no person, body, outfit or beauty, that are not icons, sprites, logos or
item art, and that are not edits of an uploaded photo. A prompt can still lie, so:

```
python scripts/contact_sheet.py story.json sheet.png
```

Open the sheet and look at every picture. Numbered entries are ribbon candidates, `B` entries
backdrops (their Ambience wallpapers, most used first), `A` entries the Agents' avatars.

- Keep only big scenes anyone could see at work and that say nothing private: landscapes,
  places, skies, towns, interiors without people. No people, faces, bodies, Agent portraits,
  outfits, nothing suggestive, nothing that shows their home, family, screen or documents.
- Set `story["ribbon"]` to four kept entries in reading order, spread across the year and
  different from each other. Fewer than three good ones: leave it empty and the row disappears.
- Set `story["backdrop"]` to the first acceptable `B` entry, or `null` for Cozy's own backdrop.
- If any `A` avatar is not something they would show at work, set `story["avatars"] = false`.

## 5. Write the words

Edit `story.json` (after composing: re-composing overwrites these):

- `headline`: one line, at most about 60 characters, in your own voice, about *this* year. Name
  a texture, not a statistic. Their language.
- `persona.name` and `persona.line` may be rewritten when a sharper true one fits. Keep it kind.
- `signature`: a short sign-off, for example your name.
- A stat may take another entry from `candidates` when it tells their year better.

## 6. Render and look at it

```
python scripts/render.py story.json leaf-2026.png [--theme dark|light] [--brand "#RRGGBB"]
```

`dark` is the default; `light` reads better on a light Discord theme. The brand colour is
Nova's magenta on Nova's cards and Cozy's presence rose otherwise; `--brand` sets the Agent's own
colour. On the rings, harnesses wear their own brand colours (from their Provider entities), Nova
is magenta, Leaf's apps are Leaf green and other Agents get their own `color` or a distinct one. The script prints `overflow`,
`free_px` and the renderer used. **Open the PNG and look at it** before showing anyone: clipped
text, a crowded ring, a picture you would not post, or a number that reads wrong all mean fix
and render again. Check two or three numbers against `facts.json`. Design rules and the exact
Cozy tokens are in `references/design.md`.

## 7. Deliver and share on Discord

Upload the PNG (`POST /api/assets/upload`, multipart `file`) and show it inline:
`![Their 2026 with Leaf](/api/assets/<id>.png)`. `facts.json`, `story.json` and the sheet stay
in scratch: they hold private detail and are never uploaded or posted.

Then tell them how to share it, in a few words:

- **They post it themselves (the usual way):** open the image full size in Leaf and save it,
  then drag it into any Discord channel or DM, or paste it, and add a line of their own.
  Discord shows a single image whole. The PNG is 2 to 3 MB, well within Discord's limits.
- **They asked from Discord** (their Agent on Discord through Leaf Discord): reply in that
  conversation with the image embedded; the bridge sends it as an attachment once its Sentinel
  has reviewed the picture. If the Sentinel holds it, say so and let them post it themselves.
- **They ask you to post it into an existing Discord conversation:** only on their explicit
  request, and only to a conversation their Agent already has. Find the binding messages route
  through `/discover/find?q=binding messages` (`POST
  /api/apps/leaf-discord/bindings/{entityId}/messages` with `content`, `deliveryContent`,
  `outputAssets: [{assetId, description}]` and an `idempotencyKey`). A Sentinel hold
  (422 or 503) waits for their approval in this discussion.

Posting anywhere public is their act unless they ask you to do it. When iterating, change one
thing at a time and keep what they liked.
