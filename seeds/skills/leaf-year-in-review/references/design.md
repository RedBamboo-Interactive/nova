# Design: one image, one template, made for Discord

**Format.** 1080 × 1350 (4:5), rendered at 2× (2160 × 2700). Discord shows a single attached
image whole, scaled to roughly 400 to 550 px wide, without cropping. The card must read at a
quarter of its size: big number ≥ 84 px, stat numbers ≥ 50 px, labels ≥ 16 px. Files are
typically 0.6 to 1.5 MB.

**Cozy.** The card is drawn in Leaf's own Cozy appearance (`@redbamboo/ui` `tokens.css`, the
"Cozy layer"), so it looks like Leaf on any feed: the person's wallpaper behind, and **two**
frosted-glass panels floating over it. Two, not more: the panels give the card its structure,
and inside them structure comes from spacing and a few hairlines, never nested cards, boxes or
extra bars. Values come from the tokens, never invented:

- Margin 24 px around, 12 px between the panels, 20 px radius, 24 to 28 px padding.
- Glass: the theme background at 62 % (dark) or 82 % (light), `blur(26px) saturate(1.4)
  brightness(.6)` in dark, a 1 px hairline at 10 % contrast, the Cozy shadow.
- Dark palette `#262830` background, `#D0D1D6` text, `#A2A3A9` muted, white for figures;
  light palette `#FAFBFC`, `#1F2328`, `#656D76`.
- Brand: the Agent's colour (Nova's magenta `#D6338A` on Nova's cards, Cozy's presence rose
  `#C74B7A` otherwise; `--brand` or `story.brand` to change it). It colours the big number, the
  year's last two digits, icon chips and the timeline ramp; nothing else.
- Ring colours say who is who. Harnesses: their Provider entity's `color` (Claude Code
  `#D97757`, Codex `#10A37F`, OpenCode `#F2EFE7`). Agents: their own `color` if set, Nova
  magenta, Leaf's apps Leaf green `#4A9D5B`, others a distinct palette colour chosen by name so
  an Agent looks the same on every card. "N more" is the quiet faint colour. A colour too close
  to the panel (near-white on light) is pulled toward the text colour until it reads.
- Kinds of work use the shared domain colours, fixed for everyone: code technology blue
  `#5B8BC4`, games teal `#26A69A`, images & music imagination violet `#7C4DFF`, stories
  presence rose `#C74B7A`, life amber `#C9944A`, learning foundation green `#4A9D5B`.
- Section titles are Inter semibold with one round icon chip, as in the shell's panel
  headers; no tracked uppercase labels, no chip on every row.
- Never text on bare wallpaper: everything sits inside a panel.

**Backdrop.** The person's own wallpaper: liked first, then most applied, newest on a tie, from
Ambience (`story.backdrops`, chosen in `story.backdrop`). Landscape format, impersonal, looked
at by the Agent like the ribbon. Without one, Cozy's own backdrop: a brand glow top right and
a violet glow bottom left over `#15161b` (light `#e9ebef`).

**One template.** The structure never changes between people, so cards compare side by side:

Top panel
1. Who: the Leaf leaf in a brand chip, "Leaf · Year in review", the name they use on
   Discord (never their real or account name), "with <Agent>", the Agent's avatar.
2. Four big pictures (16:10, 14 px radius): safe, impersonal scenes from their year,
   reviewed by the Agent, in reading order. Never icons, sprites, logos, people, portraits or
   outfits. Below three good pictures the row disappears and the year grows.
3. The year (last two digits italic in the brand) with "First day · May 5" beneath; the
   persona and the Agent's headline on the right.
4. Five stats in one row under a hairline, separated by hairlines: the big number (longest
   day streak by default, in the brand), then talking, building, making, tokens.

Bottom panel
5. Three thin rings in one row (9 px stroke, round caps, small gaps, a faint track), each
   with its title and unit centred above. The breakdown is typeset inside the hole, one line
   per segment: a coloured dot (the Agent's avatar for Agents), short name, share. No filled
   pies, no legends outside. Kinds of work in the fixed domain colours, favourite Agents in
   shades of the brand, favourite harnesses in shades of Cozy teal. Under 5 % merges into
   "N more"; five lines at most.
6. Every day (title centred like the rings): the timeline from the first day's month, centred, taking the remaining height,
   with the small facts (hour, day, busiest day, month) as one line beneath.
7. Footer under a hairline: "made with Leaf" and the Agent's signature.

**Type.** Leaf's own families: Lora for the year, persona and headline; Inter with tabular
figures for every number, label and title. JetBrains Mono is not used on the card.

**Restraint.** Two panels. Four pictures. One big number and four stats. Three rings. Every number has a plain label
and, when needed, one honest aside ("since Jun 16"). Empty space is part of the design;
never fill it with a weak metric.
