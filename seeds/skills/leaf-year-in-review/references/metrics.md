# Metrics: what each number means and where it comes from

Every metric is counted inside the review window: the first day with Leaf (first message,
discussion or AI session, never before 1 January) to the earlier of 31 December and now, in the person's time zone for days and hours. Future-dated rows (clock
tests, imported records) are outside the window and never counted. Rows owned by someone else
are skipped.

| id | Source | Counts | Floor | Caveats |
|---|---|---|---|---|
| messages | discussion compact history | person-typed text turns, excluding `<nova-event>`, `<nova-context>`, `[internal]`, notes between Agents and automation turns | 25 | Voice turns count; attachments count once. |
| words | same | words in those turns (`\w+` tokens) | 500 | "≈ N novels" at 90,000 words; "≈ N pages" at 300 words. |
| agent_words | same | words in the Agents' visible replies | 5,000 | Excludes thinking and tool output. "× War and Peace" at 587,000 words. |
| days | same | distinct local days with at least one typed message | 5 | Calendar also adds commit days. |
| streak | same | longest run of consecutive active days | 4 | |
| discussions | `discussion` entities | non-heartbeat discussions created in the year | 5 | LIVE days are one discussion each. |
| voice_messages | message contexts | turns whose `input` was not `typed` | 10 | Only recorded since contexts carry `input`. |
| commits | `git log HEAD --no-merges` on registered repositories | commits authored by the person's git name or emails | 10 | HEAD only, so rebased branch copies are not double counted. Commits before the first day with Leaf are left out. Agents committing under the person's identity count as theirs: that is their work. |
| lines | same, `--numstat` | added lines in source files only (code extensions), skipping generated, vendored, minified paths and any single-file change over 3,000 lines | 1,000 | Lowest-confidence number on the card; leave it off when a repository imports a lot of code. |
| code_sessions | `ai-session` entities | sessions attached to a repository or a non-Agent project | 10 | |
| sessions | `ai-session` entities | every AI session the person owns | 20 | |
| nightlies | `release-publication` | completed real publications | 3 | Only for people who run Release Manager. |
| images, videos, audio | `compute-job` entities | completed jobs by output content type, excluding AI sessions | 10, 5, 10 | The ledger may start mid-year; the tile then says "since". |
| sprites, music | SpriteForge and MusicForge entities | completed generations and cues | 5, 3 | |
| likes | asset verdicts | pictures marked like | 5 | Installation-wide, not dated: show only for a single-person install. |
| tokens | `ai-session` entities | tokens the models read, cache included and normalised (cache added when `cache_read` exceeds `input`, the Anthropic-style report), with tokens written as the aside | 100,000 | Coverage is recorded; sessions without counts are left out, never guessed. |
| ribbon pictures | `wallpaper-image`, Ambience wallpapers, `image-generation-output` (joined to its `image-generation-run`) | safe, non-confidential, readable impersonal prompt, no item art, icons, sprites, logos or diagnostics, not an edit of an input picture; ≤ 12 per source spread across months | 3 to show, 4 used | Never counted on the card. The Agent reviews every candidate by eye. Outfits and Agent portraits are never used: too personal. |
| roleplay | `roleplay-story` + `storyboard-session` | stories and sessions | 3 | |
| games | `atlas-game` | games on the Game Atlas map | 10 | |
| coaching | `coaching-day` | coached days | 7 | |
| automations, skills | `automation`, `agent-skill` | definitions created in the year | 3 | |
| discord | `leaf-discord-delivery` | outbound first chunks | 10 | |
| reactions | `message-reactions` stream | emoji reactions added, mojibake dropped | 15 | |
| cost | `ai-session.cost_usd` | API-equivalent spend | opt-in | Off unless the person asks. Subscriptions make it misleading. |

## Notes (small, always kind)

First day (under the year), your hour (peak local hour, "night owl" when ≥20% of messages fall
23:00 to 05:00, "early riser" at 08:00 or before), your weekday, your busiest day (≥20 messages),
your month, bilingual (≥20 messages in each of French and English by a light word heuristic),
your emoji (≥5 uses).

## Adding a metric

Add the probe to `collect.py` (optional, recorded in `sources`), then one `add(...)` line in
`compose.py` with a floor that a proud person would still be proud of. If a number can only be
true for a few people, give it a high floor rather than a low weight. Never add a metric whose
natural reading is a shortfall (failures, unread, pending, abandoned).

## Charts

| chart | Source | Unit | Shown when | Stand-ins |
|---|---|---|---|---|
| Where your time went | per-message kinds from the conversation scan (`kinds.py`), Agent overrides in `kinds.json` | typed messages | ≥ 30 messages and ≥ 2 kinds at 4% or more; kinds under 4% are left out of the legend | your hours, then your week |
| Favourite Agents | completed `compute-job` rows by `owner_agent_id`; Agents by entity, plugins and app ids grouped as "Leaf apps"; unknown and direct API callers left out | jobs (AI turns, images, voice, music, workflows) | ≥ 2 rows at 0.5% or more, ≥ 20 jobs | what the main Agent did, by kind of job; then your hours |
| Favourite harnesses | `ai-session.provider` mapped to a harness name (Claude Code, Codex, OpenCode…), top two models each | sessions (share written inside the ring) | any harness with ≥ 5 sessions (ring, up to five lines) | none: the row holds two rings |
| Small facts | notes above | text | when at least one note survives (four at most), one line under the timeline | none |

Kinds are classified per typed message: a chat whose title names its kind counts whole as that
kind; LIVE days and unreadable titles are sorted message by message, a short reply (≤ 12
characters) inheriting the kind before it. Plain question words are not cues. The Agent reviews
the largest discussions and corrects obvious mis-sorts in `kinds.json` before composing.
