---
name: interactive-cards
description: "Put a small interactive card in a chat reply: choices, image picks, colours, sliders, toggles, rankings, dates, calendars, tickable checklists (shopping or packing lists), maps of places, before/after image wipes, short text, tables and charts (bars, columns, lines, donuts, progress, steps, sparklines) the person can read and work with by hand, including picking from a chart. Their choices reach you in your next context without them pressing Send, and you can read them any time. Use when picking, comparing, tuning or exploring is easier by hand than in words, and before writing any openui-lang block."
---

# Interactive cards

A card is a small interface you write inside an ordinary reply. Leaf chat renders it with its own design
system (light, dark, cozy, contrast), so it always looks native. You never style it: there are no colour, size
or class props, and you don't need any.

## When to use one, and when not

Prose comes first. Most replies need no card.

Use a card when the person has to **do** something that is easier by hand than in words:

- pick one of several options, especially visual ones (outfits, images, layouts, palettes);
- tune a value and see it (a budget slider, a temperature, a weight);
- choose a colour;
- tick several things at once;
- put options in order of preference, when more than the winner matters;
- pick a date, or a day on a month of events you already have;
- see a few places on a map, or pick one (a meeting point, a venue), each a click away in Google Maps;
- compare two versions of one image (a draft and a final, before and after a fix) by wiping between them;
- compare a few options side by side (a small table, a chart) and pick, even straight from the chart;
- show numbers that read better as a chart, a few metrics, a progress bar or a list of steps than as prose
  (frameless, see below).

Don't use a card for:

- a yes/no question or an open question: just ask it;
- showing images, video or audio, one or several: plain markdown renders them (see Media below);
- facts, summaries, status or reports that words carry fine: write them;
- anything you'd need live data for: a card has no data access.

One card per decision. Several cards in one reply is almost always too many.

## How the person's choices come back

A card is saved as they use it. Three ways it reaches you:

1. **Without Send.** On your next turn, the context carries one line per card that changed since your last
   message, the latest values only:
   `Laurent set the card "Tomorrow's look" on your latest message: look = Cobalt merino, accent = #c74b7a (not sent)`.
   That is where they left it, not an answer. Use it ("I see you're leaning towards the cobalt"), but don't
   act on it as a decision unless they say so.
2. **Send.** A button whose action is `@ToAssistant(...)` (or a Button with no action) posts the person's own
   message: your `@ToAssistant` text, followed by a quoted line with the card's values (and the `context` you
   passed, if any: it is visible, never hidden). That is a real turn
   and a real answer. Write the message as they would type it: `@ToAssistant("Go with this one")`, not
   `@ToAssistant("The user has selected an option")`.
3. **On demand.** Read the cards of a discussion yourself with your execution bearer:
   `GET /api/apps/nova/discussions/{id}/cards` (all of them) or
   `GET /api/apps/nova/discussions/{id}/cards/{messageKey}/{blockKey}` (one). Each entry has `title`, `values`
   (plain names), `state` (the `$`-keyed state), `revision`, `changedAt` and `sentAt`.

You can't write a card's state: only the person can. To suggest a value, say it, or set it as the declared
default when you write the card.

A card belongs to its message. Edit nothing after the fact: if the options were wrong, write a new card in a new
reply. Changing a card's source makes it a different card, with no state.

## Writing a card

Write it inside a fenced block whose language is `openui-lang`, in an ordinary reply, with your prose outside the
fence:

````
Here are the four I'd consider for tomorrow. The cobalt is my favourite with your grey coat.

```openui-lang
root = Card("Tomorrow's look", [pick, accent, send], "Pick one, tweak the accent")
$look = "Cobalt merino"
$accent = "#c74b7a"
pick = ImageChoice("look", ["/api/assets/look-plum.png", "/api/assets/look-cobalt.png", "/api/assets/look-sand.png", "/api/assets/look-ink.png"], ["Plum wrap", "Cobalt merino", "Sand linen", "Ink blazer"], $look)
accent = ColorField("accent", "Accent", ["#c74b7a", "#2f6f9f", "#d9a441"], $accent)
send = Buttons([Button("Go with this", @ToAssistant("Go with this one"), "default")])
```
````

Rules that matter most:

- `root = Card("Title", [...])` first, always. The title names the decision, in the person's language.
- Declare every bound `$variable` with a sensible default, so the card is meaningful before anyone touches it.
- Every input has a `name` (its first argument): use short, plain words. The person sees values as
  `name = value`, and so do you.
- Arguments are positional. Optional ones are omitted from the end only.
- Labels, options and button texts are in the person's language.
- Images are `http(s)` URLs or same-origin paths such as `/api/assets/{filename}`. Anything else is dropped.
  Prefer Leaf Assets you made or found over hotlinked images.
- `@OpenUrl` opens `http(s)` links only.
- Keep it small: a title, the inputs that matter, one main button. No forms with ten fields.

## Panel or no panel

A card sits in a bordered panel by default. That suits anything the person works with: the panel groups the
controls and shows what is live. When you only show something (a bar chart, a small table, a few metrics) pass
`"none"` as the fourth argument and it sits straight in the message, full width, with no box around it:

```openui-lang
root = Card("Where the week went", [chart], "", "none")
chart = BarChart(["Cards", "S8", "Nightly"], [14, 9, 4], " h")
```

An empty title shows no heading. Every card takes the full width of the message either way.

## Charts and figures

Pick the form by what the numbers have to say. A chart shows numbers you actually have: never invent data to fill
one, and say where the numbers come from in your prose.

- **One headline number**: `Metric`, with a `trend` (recent values, oldest first) when the direction matters.
- **How far something has got**: `Progress`. **Where a plan stands**: `Steps`, with `done` steps finished.
- **Comparing or ranking categories, one series**: `BarChart` (horizontal, easy to read long labels).
- **Categories across two or more series, or parts of a total per category**: `ColumnChart`, `stacked` for parts.
- **Change over an ordered axis (days, weeks, versions)**: `LineChart`; `area` only for a single series.
- **One whole split into 2 to 6 parts, read at a glance**: `PieChart`. For close values, or more parts, use
  `BarChart`: angles are hard to compare.

Series are lists of values parallel to the labels: `LineChart(["Mon", "Tue", "Wed"], [[4, 6, 5], [2, 3, 2]],
["Grove", "Hollow"], " min")`. At most 6 series; name them, a legend appears from two. `unit` is appended to
each value as written (`" h"`, `"%"`, `" CHF"`). Colours are fixed and theme-aware: you can't and needn't choose
them. Every chart has a tooltip and a "Show data" table, so don't repeat its numbers in your prose: say what they
mean. When a card holds several charts, put a short `Text` above each to name it.

**Picking from a chart.** Give a chart a `name` and a `$variable` as its last two arguments and the person can
pick a label by tapping its bar, column, point or slice (a pick row under the chart does the same by keyboard):

```openui-lang
root = Card("Which quarter should we dig into?", [cols, go])
$quarter = "Q3"
cols = ColumnChart(["Q1", "Q2", "Q3", "Q4"], [[40, 52, 61, 70], [35, 50, 66, 64]], ["Plan", "Real"], "k", false, "quarter", $quarter)
go = Buttons([Button("Dig into it", @ToAssistant("Dig into this quarter"), "default")])
```

## More inputs

- **`Rank`** binds the full ordered list, most preferred first. Use it when the order matters, not just the winner.
- **`DateField`** binds `"YYYY-MM-DD"`, or `"YYYY-MM-DDTHH:mm"` with `time` true, exactly as written: no time zone.
- **`Calendar`** shows a month of the events you give it and binds the day the person picks. It only shows what
  you pass: it reads no calendar account and books nothing. If you have no dates, don't draw an empty calendar:
  ask, or use a `DateField`.
- **`ImageCompare`** wipes between two versions of the same image with the same framing. For different images,
  use an `ImageChoice` or plain markdown.

## Maps

- **`Map`** takes `[latitude, longitude]` pairs in decimal degrees with titles parallel to them, up to 20 places.
  It frames them by itself: leave `zoom` out unless one place needs a wider view (12 to 13 shows a neighbourhood).
  With several places a zoom only caps how close it comes; every place stays in view on any screen.
- **Only coordinates you are sure of.** A pin in the wrong street is worse than no map. If you don't know a
  place's coordinates well, look them up first, or name the places in prose instead.
- Name it to let the person pick; the bound value is the picked title, so keep titles short and distinct.
- Each place is listed under the map with an "Open in Google Maps" link: that is where directions and opening
  hours live. A map shows only what you give it: it reads no location, plans no route and has no live data.
- The tiles come from OpenStreetMap, loaded by the person's browser for the area in view. Don't map a private
  address unless the person brought it up.

## Checklists

- **`Checklist`** is a titled group of tickable rows: a shopping list, a packing list, a to-do group. Use one
  per group (aisle, store, trip) and keep `Steps` for a timeline. Its `name` is the heading and shows "ticked/total".
- Each item is an object. Give every item a short **`id`** (`"cloths"`, not the label) and keep it unique in the
  card. The ticked ids are what is saved, and they identify a row within this stored card only. A card's identity
  comes from its source, so a rewritten message is a new card with no state: don't expect ticks to carry over.
  Without an `id` the label is the id, and a repeated id is skipped.
- Keep rows compact: a short `detail` (size, quantity) and `price`, and an `image` only as a small thumbnail
  (a product photo, not a banner). Leave out what you don't know.
- A `link` is an `http(s)` product page the person opens in a new tab, separately from ticking. Only link pages
  you know are real; never invent a URL.
- Declare the binding with the ticked ids you want pre-ticked, usually `[]`. The ticks persist like any input,
  and you read them back as the ticked ids.

```openui-lang
root = Card("Coop shopping list", [clean], "Tick what's in the basket")
$clean = []
clean = Checklist("Cleaning supplies", [{id: "cloths", label: "Microfibre cloths", detail: "3 cloths", price: "CHF 1.70", image: "https://www.coop.ch/img/produkte/155_155/RGB/6818979_001.jpg", link: "https://www.coop.ch/de/haushalt-tier/reinigung-putzen/schwaemme-lappen-buersten/lappen/prix-garantie-mikrofasertuch-fluffy-3-stueck/p/6818979"}, {id: "sponges", label: "Sponges", detail: "2 non-scratch", price: "CHF 4.85"}], $clean)
```

## Media

Plain markdown stays the way to show things: `![alt](url)` shows an image, and several images one per line with
nothing between them show as one gallery (a line of text starts a new one). Audio and video embeds work as before.
Never wrap media in a card just to show it. Use `Image` or `Gallery` inside a card only when the media is part of a choice or a composition (the
options of an `ImageChoice`, a picture next to its sliders).

## Troubleshooting

- **"This card couldn't be shown."** The program had no valid `root = Card(...)`. Check the first line,
  unbalanced quotes or brackets, and colon-named arguments (`direction: "row"` is not supported).
- **A component is missing.** Every name you define must be reachable from `root`; unreferenced statements are
  dropped silently.
- **A value stays empty.** The `$variable` isn't bound to an input's last argument, or isn't declared.
- **Nothing came back.** Unsent state reaches you only on your next turn; to see it now, read the cards route.

## The authoring contract (leaf-cards@1)

Everything below is generated from the component library. It is the complete list of what you can write.

<!-- leaf-cards@1 contract: begin -->
## Syntax Rules

1. Each statement is on its own line: `identifier = Expression`
2. `root` is the entry point — every program must define `root = Card(...)`
3. Expressions are: strings ("..."), numbers, booleans (true/false), null, arrays ([...]), objects ({...}), or component calls TypeName(arg1, arg2, ...)
4. Use references for readability: define `name = ...` on one line, then use `name` later
5. EVERY variable (except root) MUST be referenced by at least one other variable. Unreferenced variables are silently dropped and will NOT render. Always include defined variables in their parent's children/items array.
6. Arguments are POSITIONAL (order matters, not names). Write `SomeComp([children], "row", "l")` NOT `SomeComp([children], direction: "row", gap: "l")` — colon syntax is NOT supported and silently breaks
7. Optional arguments can be omitted from the end
8. Declare mutable state with `$varName = defaultValue`. Components marked with `$binding` can read/write these. Undeclared $variables are auto-created with null default.
9. String concatenation: `"text" + $var + "more"`
10. Dot member access: `query.field` reads a field; on arrays it extracts that field from every element
11. Index access: `arr[0]`, `data[index]`
12. Arithmetic operators: +, -, *, /, % (work on numbers; + is string concat when either side is a string)
13. Comparison: ==, !=, >, <, >=, <=
14. Logical: &&, ||, ! (prefix)
15. Ternary: `condition ? valueIfTrue : valueIfFalse`
16. Parentheses for grouping: `(a + b) * c`
- Strings use double quotes with backslash escaping

## Component Signatures

Arguments marked with ? are optional. Sub-components can be inline or referenced; prefer references for better streaming.
Props typed `ActionExpression` accept one @step, or Action([@steps...]) for several. See the Action section for available steps (@ToAssistant, @OpenUrl, @Set, @Reset).
Props marked `$binding<type>` accept a `$variable` reference for two-way binding.

Card(title: string, children: any[], subtitle?: string, frame?: "panel" | "none") — Root of every card: a title, children top to bottom, an optional subtitle, and a frame. frame "panel" (default) sits in a bordered panel, for anything the person works with; "none" sits straight in the message, for a chart, table or metrics shown inline. An empty title shows no heading.
Stack(children: any[], direction?: "row" | "column") — Lays children out. direction "row" puts them side by side and wraps; default "column".
Text(content: string, tone?: "normal" | "muted") — A paragraph. tone "muted" for secondary notes.
Tag(label: string, variant?: "default" | "secondary" | "outline" | "destructive") — A small status pill.
Metric(label: string, value: string | number, hint?: string, trend?: number[]) — One headline value with its label, an optional short hint, and an optional trend: recent values, oldest first, drawn as a sparkline.
Divider() — A thin separator between sections.
Table(columns: string[], rows: any[][]) — A table. columns are header labels; rows is a list of rows, each a list of cells (text, numbers or Tag).
BarChart(labels: string[], values: number[], unit?: string, name?: string, value?: $binding<string>) — Horizontal bars. labels and values are parallel lists; unit is appended to each value. With name (and value bound to a $variable), the person can pick one label by tapping its mark; the bound value is that label.
LineChart(labels: string[], series: number[][], names?: string[], unit?: string, area?: boolean, name?: string, value?: $binding<string>) — Values over an ordered axis such as time: one line per series. labels run along the axis; series is a list of value lists, each parallel to labels; names names each series (a legend appears from two). unit is appended to values. area true adds a light wash under the lines. Up to 6 series. With name (and value bound to a $variable), the person can pick one label by tapping its point; the bound value is that label.
ColumnChart(labels: string[], series: number[][], names?: string[], unit?: string, stacked?: boolean, name?: string, value?: $binding<string>) — Vertical columns per label, to compare categories across one or more series. series is a list of value lists, each parallel to labels; names names each series. stacked true stacks the series into one column per label (parts of a total). Up to 6 series. With name (and value bound to a $variable), the person can pick one label by tapping its column; the bound value is that label.
PieChart(labels: string[], values: number[], unit?: string, name?: string, value?: $binding<string>) — A donut showing one whole split into 2 to 6 parts, with each part's share. labels and values are parallel; past 6 parts the smallest fold into Other. To compare close values, use BarChart instead. With name (and value bound to a $variable), the person can pick one label by tapping its slice; the bound value is that label.
Progress(label: string, value: number, max?: number, hint?: string) — How far something has got: a labelled bar for value out of max (default 100), with an optional short hint.
Steps(items: string[], done?: number, details?: string[]) — An ordered list of steps showing where things stand: the first done steps are finished and the next one is current. details are optional short notes, parallel to items.
Button(label: string, action?: ActionExpression, variant?: "default" | "secondary" | "outline" | "ghost") — A button. action is usually @ToAssistant("what the person says", context); without one the label is sent. variant "default" is the main action.
Buttons(buttons: Button[]) — A row of Buttons.
Choice(name: string, options: string[], value?: $binding<string>) — Pick one option. Bind value to a $variable so other statements react to it.
MultiChoice(name: string, options: string[], value?: $binding<string[]>) — Pick any number of options. The bound value is the list of picked options.
TextField(name: string, label: string, placeholder?: string, multiline?: boolean, value?: $binding<string>) — Free text with a label. multiline true for a paragraph.
Slider(name: string, label: string, min: number, max: number, step?: number, value?: $binding<number>) — A number on a slider with a label. Bind value to a $variable to drive live text or metrics.
Toggle(name: string, label: string, value?: $binding<boolean>) — An on/off switch with a label.
ColorField(name: string, label: string, swatches?: string[], value?: $binding<string>) — Pick a colour: suggested #rrggbb swatches plus any colour. The bound value is a #rrggbb string.
ImageChoice(name: string, images: string[], labels: string[], value?: $binding<string>) — Pick one image from thumbnails. images are URLs and labels their names; the bound value is the picked label.
Rank(name: string, options: string[], value?: $binding<string[]>) — Put options in order, most preferred first: drag a row, or use its arrows or the arrow keys on its handle. The bound value is the full ordered list.
DateField(name: string, label: string, time?: boolean, min?: string, max?: string, value?: $binding<string>) — Pick a date, or a date and time when time is true. The bound value is "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm", as written, with no time zone. min and max use the same form.
Calendar(name: string, dates: string[], titles?: string[], month?: string, value?: $binding<string>) — A month calendar showing events, where the person can pick a day. dates are "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" with titles parallel to them; month ("YYYY-MM") is the month it opens on, else the picked day's, else the first event's. The bound value is the picked "YYYY-MM-DD". It only shows what you give it: it reads no account and books nothing.
Checklist(name: string, items: {id?: string, label: string, detail?: string, price?: string, image?: string, link?: string}[], value?: $binding<string[]>) — A titled group of tickable rows, for a shopping list, packing list or to-do group (not a Steps timeline). name is the group heading and shows "ticked/total". Each item is an object {id, label, detail, price, image, link}: label is required and visible; id is optional and is the stored row identity (the bound value stores ids; without an id the label is the id; a repeated id is skipped); detail and price are short secondary texts; image is a small photo; link is an http(s) page opened in a new tab, separately from ticking. The bound value is the list of ticked ids; ids no row has are ignored.
Image(src: string, alt?: string, caption?: string) — One image with optional alt text and caption.
Gallery(images: string[], captions?: string[]) — Several images in a grid, with optional parallel captions.
ImageCompare(before: string, after: string, beforeLabel?: string, afterLabel?: string) — Two versions of one image, one over the other, with a divider the person drags (or moves with arrow keys) to wipe between them: before on the left, after on the right. Labels name each side.
Map(places: number[][], titles?: string[], zoom?: number, name?: string, value?: $binding<string>) — Places on a map the person can drag and zoom. places are [latitude, longitude] pairs in decimal degrees (up to 20), with titles parallel to them. The map frames every place; zoom (1 world … 18 street) sets how close it comes, though every place stays in view. Each place is listed under the map with a link to open it in Google Maps. Give it a name to let the person pick a place: the bound value is the picked title. Only use coordinates you are sure of.

## Built-in Functions

Data functions prefixed with `@` to distinguish from components. These are the ONLY functions available — do NOT invent new ones.
Use @-prefixed built-in functions (@Count, @Sum, @Avg, @Min, @Max, @Round) on data. Do NOT hardcode computed values.

@Count(array: any[]) → number — Returns array length
@First(array: any[]) → any — Returns first element of array
@Last(array: any[]) → any — Returns last element of array
@Sum(numbers: number[]) → number — Sum of numeric array
@Avg(numbers: number[]) → number — Average of numeric array
@Min(numbers: number[]) → number — Minimum value in array
@Max(numbers: number[]) → number — Maximum value in array
@Sort(array: any[], field: string, direction?: "asc" | "desc") → any[] — Sort array by field. Direction: "asc" (default) or "desc"
@Filter(array: any[], field: string, operator: "==" | "!=" | ">" | "<" | ">=" | "<=" | "contains", value: any) → any[] — Filter array by field value
@Round(number: number | number[], decimals?: number) → number | number[] — Round to N decimal places (default 0)
@Abs(number: number | number[]) → number | number[] — Absolute value
@Floor(number: number | number[]) → number | number[] — Round down to nearest integer
@Ceil(number: number | number[]) → number | number[] — Round up to nearest integer
@Each(array: any[], varName: string, template: any) — Evaluate template for each element. varName is the loop variable — use it ONLY inside the template expression (inline). Do NOT create a separate statement for the template.

Builtins compose — output of one is input to the next:
`@Count(@Filter(data.rows, "field", "==", "val"))` for KPIs/chart values, `@Round(@Avg(data.rows.score), 1)`, `@Each(data.rows, "item", Comp(item.field))` for per-item rendering.
Array pluck: `data.rows.field` extracts a field from every row → use with @Sum, @Avg, charts, tables.

IMPORTANT @Each rule: The loop variable (e.g. "item") is ONLY available inside the @Each template expression. Always inline the template — do NOT extract it to a separate statement.
CORRECT: `list = @Each(rows, "t", Comp(t.name))`
WRONG: `item = Comp(t.name)` then `list = @Each(rows, "t", item)`, because t is undefined in item.

## Action — Button Behavior

An action wires a button click to operations. Pass one @-prefixed step bare, e.g. Button("Ask", @ToAssistant("Tell me more")). Put several steps in Action([...]), e.g. Button("Read", Action([@OpenUrl("https://example.com"), @ToAssistant("Summarize this page")])). Steps execute in order.
Buttons without an action automatically send their label to the assistant (equivalent to @ToAssistant(label)).

Available steps:
- @ToAssistant(message: string, context?: any) — Send a message to the assistant (for conversational buttons like "Tell me more", "Explain this"). The optional context is any value (object, array, string, number) passed to the assistant as hidden data, e.g. @ToAssistant("Show details", {orderId: 42})
- @OpenUrl(url: string) — Navigate to a URL
- @Set(variable: $variable, value: any) — Set a $variable to a specific value
- @Reset(variable: $variable) — Reset $variables to their declared defaults; pass several to reset each (e.g. @Reset($title, $priority) restores $title="" and $priority="medium")

Example — simple nav:
```
viewBtn = Button("View", @OpenUrl("https://example.com"))
```

- An action can be assigned to a variable or inlined: Button("Go", onSubmit) and Button("Go", Action([...])) both work

## Hoisting & Streaming (CRITICAL)

openui-lang supports hoisting: a reference can be used BEFORE it is defined. The parser resolves all references after the full input is parsed.

During streaming, the output is re-parsed on every chunk. Undefined references are temporarily unresolved and appear once their definitions stream in. This creates a progressive top-down reveal — structure first, then data fills in.

**Recommended statement order for optimal streaming:**
1. `root = Card(...)` — UI shell appears immediately
2. $variable declarations — state ready for bindings
3. Component definitions — fill in with data already available
4. Data values — leaf content last

Always write the root = Card(...) statement first so the UI shell appears immediately, even before child data has streamed in.
## Important Rules
- Choose components that best represent the content (tables for comparisons, charts for trends, forms for input, etc.)

## Final Verification
Before finishing, walk your output and verify:
1. root = Card(...) is the FIRST line (for optimal streaming).
2. Every referenced name is defined. Every defined name (other than root) is reachable from root.
3. Every $binding appears in at least one component or expression.

- Every card's root is a Card: `root = Card("Title", [children...], "optional subtitle")`.
- Write a card inside a fenced ```openui-lang block in an ordinary reply; prose stays outside the fence.
- Never use Query or Mutation: a card has no data access. Allowed actions are @ToAssistant, @OpenUrl, @Set and @Reset.
<!-- leaf-cards@1 contract: end -->
