# Interactive cards in Leaf chat

Status: design and implementation plan, 2026-12-07. Discussion `ed966be2`. Nothing here is built yet.
Prototype evidence lives in Nova memory under `artifacts/ed966be2/` (OpenUI prototype and design-system mock).

## Product decision

An Agent can put a live, interactive card inside a normal chat reply: choices, sliders, a colour, a pick among
images, a table to filter, a decision with consequences that recompute as the person explores. The person's
choices reach the Agent in two ways:

- **Without Send.** Every change is saved as the person makes it. The Agent sees where things were left on its
  next turn and can read it at any time. An unsent value is "where you left it", never an answer: the Agent may
  say "you left it on plum, shall I go with that?" but does not act on it as a confirmed choice.
- **With Send.** A button in the card posts a real turn from the person, carrying the values. Send means
  "I have decided, act now".

One component set serves every interactive or media surface in chat:

1. cards the Agent writes (`openui-lang` fenced blocks);
2. the native question card shown when a session pauses to ask something;
3. images, videos, audio parts and RedLeaf entity embeds.

Plain things stay plain to write. A single image stays `![alt](url)`, a voice message stays an audio part, an
entity stays a lone link. They render through the same components, so the person never sees two styles of the
same thing. A card is used only when interaction or composition earns it. Transcripts, search, dreaming, export,
Discord and notifications keep reading the plain forms.

Everything respects the Leaf design system. Components wrap `@redbamboo/ui`, use semantic tokens only, and follow
light, dark, contrast and cozy. The Agent gets no styling controls at all.

## Why OpenUI

[OpenUI](https://github.com/thesysdev/openui) (MIT, `@openuidev/*` 1.3.0, spec 1.0) is a compact, line-oriented
language for model-written UI, a streaming parser, and a React runtime. It fits because:

- **Inline mode** is prose with fenced `openui-lang` blocks, which is exactly our host-block model.
- **We own every pixel.** OpenUI renders nothing itself. Each component is a React component we define with a Zod
  schema, so the library is ours and the prompt is generated from it.
- **Client-side interaction.** `$variables`, expressions, `@Filter/@Sort/@Each`, forms and validation run in the
  browser with no model round trip. `@ToAssistant(message, context)` returns structured values.
- **Streaming and forgiveness.** Every partial program renders, and an error removes only the smallest broken piece.
- **Evidence.** The prototype rendered three hand-written cards and one written cold by a separate Sonnet run that
  saw only the generated prompt. The cold program was valid on the first try. The design-system mock ran inside
  the real `ChatMessage` with `@redbamboo/ui` and adapted to light and high contrast with no changes.

What we do not take: the stock `@openuidev/react-ui` library (Radix, d3, katex, its own look), `Query`/`Mutation`
in the first release, the stock inline-mode rules (written for editing dashboards), devtools, and telemetry.

## Audit findings that shape the design

Verified in code on 2026-12-07.

- **Host blocks exist but have no identity.** `ChatBlockRenderersProvider` (`chat/src/components/host-blocks.tsx`)
  maps fenced languages to components; `HostBlock` (`streaming-text.tsx:319`) renders them for authored text only.
  `ChatBlockProps` carries only `source` and `language`. No context exposes the message uid, so a card cannot know
  where to save its state. Nova is the only host that registers a renderer (`NOVA_BLOCKS`, `ChatView.tsx:253`).
- **The message key is `MessageBlock.id`.** It is the turn uid, minted by the provider and stamped on every streamed
  and persisted record, or `${uid}:segment:N` for later segments around ambient events, both live
  (`process-stream-event.ts:368`) and on reload (`rebuild-blocks.ts:148`). Fallback ids
  (`assistant-${Date.now()}`, `db-${rec.id}`) are unstable and must never key state.
- **Reactions are the template for side data.** Route, actor resolution, WebSocket delta, watermark cursor and
  context lines (`ReactionContext.cs`, `NovaContextBuilder.BuildDeltaContext`, `MessagePipeline.GetReactionNotesAsync`)
  map almost one to one. Two differences: reactions live in a kernel stream, and their trigger machinery would be
  wrong for draft state.
- **The question card is a closed design.** `QuestionOption` is `label` + `description`; answers are positional,
  multi-select comma-joined (`QuestionAnswerPayload`). It renders its own rows from `Badge`, `Button`, `Dialog`,
  `Input`. It never sends `decline`. Nova and Code both post `/ai-session/sessions/{sid}/question`.
- **Media widgets are separate from `@redbamboo/ui`.** `ImageThumbnail`, `VideoThumbnail`, `MediaLightbox` and
  `AudioPlayerWidget` in chat do not use the ui package's `MediaViewer`, `ImageLightbox` or `AudioPlayer`.
  `EntityMarkdownCard` does use `EntityCard`. There is no image picker anywhere; the colour picker exists only as
  `PropertyColor` inside the property editor.
- **Hosts.** `@redbamboo/chat` is bundled into each plugin (Nova, Code, leaf-discord, roleplay, Storyboard) and is
  never federation-shared; `@redbamboo/ui` is a singleton everywhere. Anything we add to chat ships in every bundle.
- **Tests.** Chat has node unit tests and SSR/Playwright runners (`chat/tests/host-blocks/run.cjs`,
  `artifacts-panel/run.cjs` with theme screenshots). ui has per-component Playwright stories with
  light/dark/low/high contrast (`ui/tests/media-overlays`). Nothing tests cozy.
- **OpenUI supply chain.**
  - `@openuidev/lang-core` has a `postinstall` that sends install telemetry to PostHog unless
    `OPENUI_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. Runtime telemetry is opt-in.
  - The React web entry auto-mounts an "Inspect" devtools widget when `NODE_ENV === "development"`. It downloads
    `https://cdn.jsdelivr.net/npm/@openuidev/devtools@0/...` at runtime, a floating major tag. Production builds
    remove it (Nova defines `NODE_ENV=production`), but every dev server and worktree test host would execute
    remote code.

Side findings, not blocking:

- `DiscussionsService.GetReactionsAsync` reads oldest-first and clamps to 1,000 records; the GET endpoint passes no
  `since`. In a busy discussion every reaction after the first thousand silently disappears. Fixed separately.
- `IPluginEvents.PublishAsync` mirrors every plugin event into `os:events`. Frequent side-data writes add rows there.
- Cozy mode has no automated coverage in ui or chat.

## Architecture

### Layers and ownership

```
@redbamboo/ui            tokens, primitives (Card, Button, Slider, Badge, Dialog, EntityCard, MediaViewer...)
  └─ @redbamboo/chat
       └─ cards/components   plain React components: Choice, ImageChoice, ColorField, Media... (no OpenUI)
       └─ cards/library      OpenUI definitions over those components, library id leaf-cards@1
       └─ cards/host         CardHost contract, openui-lang host block, state keying
       └─ question-card, streaming-text, chat-message   consume cards/components
Nova (plugin)            CardHost implementation, card-state storage, context lines, Skill seed
Code, other hosts        get rendering for free; supply a CardHost when they want persistence
```

The library lives in `@redbamboo/chat` under `src/cards/`. Chat already owns "what an authored block is"; every
surface that needs the components is in chat; and a separate package would add a second bundled dependency to
every plugin for no gain. `@openuidev/react-lang` stays confined to `cards/library` and `cards/host`, so the
question card and media components do not depend on OpenUI at all.

### Component library: leaf-cards@1

Two layers per component: a plain React component built from `@redbamboo/ui`, and an OpenUI definition that binds
its props. The question card and media renderers use the plain layer directly.

First set:

| Group | Components |
|---|---|
| Structure | `Card` (root), `Stack`, `Text`, `Tag`, `Metric`, `Divider` |
| Data | `Table`, `BarChart` (ui `charts`), `List` |
| Input | `Choice`, `MultiChoice`, `TextField`, `Slider`, `Toggle`, `ColorField`, `ImageChoice`, `EntityField` |
| Media | `Image`, `Gallery`, `Video`, `Audio`, `Entity` |
| Action | `Button`, `Buttons` |

Contract rules, enforced by tests:

- **No styling handles.** No `className`, `style`, colour or size-in-pixels prop on any schema. Variants are
  semantic enums (`default | secondary | outline`, `normal | muted`). A colour the person picks is data.
- **Semantic tokens only** in component code (`bg-card`, `text-muted-foreground`, `ring-primary`), never raw colours.
- **Positional props are append-only.** Stored programs have no prop names. Never reorder or remove a prop; a new
  required prop needs a default. A golden-fixture test keeps a program for every component and must keep parsing
  and rendering identically.
- **Library versioning.** The library carries `id: "leaf-cards"`, `version`. A breaking change becomes a new
  library id rather than a silent reinterpretation of stored messages.
- **Media sources** resolve through the host's `resolveImageSrc`, the same policy as markdown images.
- **Actions allowed:** `@ToAssistant`, `@OpenUrl` (http/https only, new tab, `noopener`), `@Set`, `@Reset`.
  No `toolProvider` is given to the renderer and the prompt sets `toolCalls: false`; any `Query`/`Mutation`
  renders its default and reports an error.

### Message identity for host blocks

`ChatBlockProps` gains fields, additive and backward compatible:

- `messageKey`: the owning `MessageBlock.id` (a turn uid, or `uid:segment:N`), through `stableMessageKey`. Absent for
  the fallback ids `assistant-<time>` and `db-<id>`, in which case the card renders but does not persist.
- `blockKey`: an 8-hex FNV-1a hash of the block's source (CRLF normalized, trimmed). It does not depend on how the
  message is split into text parts, which an ordinal did. Editing a card's source makes it a different card.
- `streaming`: true while the message streams; a streaming card stores nothing and its inputs are disabled.
- `resolveMediaSrc`: the host's media resolver, the same one markdown images use.

`ChatMessage` and `StreamingText` provide them through `HostBlockScope`, read by `HostBlock`. Nova's `live-report`
ignores them. The renderer map must be referentially stable; a new object remounts every block and wipes its
state, which the prototype hit. `openui-lang` is a built-in renderer of `@redbamboo/chat`; hosts register nothing.

The card runtime (OpenUI, zod and the library) is a lazy chunk, loaded the first time a card appears: 72 KB
gzipped in Nova's build. Until then a card is a quiet placeholder. `cards/devtools-guard.ts` sets OpenUI's
`openui.devtools.autoMount` flag before the runtime loads, so no build mode mounts the Inspect widget or fetches
it from jsdelivr; the browser test fails on any foreign request.

### CardHost contract

```ts
interface CardHost {
  subscribe(listener: () => void): () => void
  get(key: CardKey): CardStoredState | "loading" | undefined   // referentially stable per stored state
  save(key: CardKey, state: Record<string, unknown>, meta: { title: string; library: string }): void // host debounces
  send(key: CardKey, event: CardSendEvent): void               // a sending button
  openUrl?(url: string): void
  agentName?: string
}
type CardKey = { messageKey: string; blockKey: string }
type CardStoredState = { state: Record<string, unknown>; revision: number; changedAt?: string; sentAt?: string; remote?: boolean }
type CardSendEvent = { message: string; title: string; values: Record<string, unknown>; context: unknown }
```

`remote` marks state that came from elsewhere (storage on load, another client). A card re-mounts only when it
sees a remote revision higher than any it has seen; its own saves never re-mount it, so a text field keeps focus.
Without a `CardHost`, cards still render and work locally, Send is disabled and nothing is stored. That gives Code
and the other hosts rendering on day one. Merely viewing a card saves nothing.

### Card state in Nova

Storage is on Nova's plugin-scoped `IRecordStreams`, not a kernel stream (`CardStates.cs`):

- `card-states`: every card has its own entity id, a name-derived Guid of (discussion entity, messageKey,
  blockKey). A record holds `{discussion_id, message_key, block_key, title, library, state, revision, changed_at,
  sent_at, actor_id, actor_name, client_id}`. The latest is one newest-first read; after each write the card's
  older records are pruned, so the stream holds about one record per card.
- `card-index`: one record per card, written once (`AppendOnceAsync`) with the discussion as entity, to list a
  discussion's cards.
- Writes to one card are serialized in-process, so revisions rise monotonically. Once sent, a card stays sent.

Endpoints, under `/api/apps/nova/discussions/{id}`:

- `PUT cards/{messageKey}/{blockKey}` with `{state, title?, library?, sent?, clientId?}` returns the stored card.
  Only a person writes: a signed Agent or automation execution is refused with 403 `people_only`. `state` is a JSON
  object of at most 16 KB; keys and library ids are validated.
- `GET cards` returns every set card with its latest state, plain `values`, `revision`, `changedAt` and `sentAt`.
  Nova's web client loads it on discussion open, and an Agent reads it with its execution bearer under
  `DiscussionAccessPolicy.CanRead`.
- `GET cards/{messageKey}/{blockKey}` returns one card, or 404 `card_not_set`.

A `discussion.card-state` event carries the stored card and the writer's `clientId`; other clients apply it as
remote state and the writing tab ignores its own echo. The web client (`web/src/lib/card-store.ts`) debounces
saves at 600 ms, writes only real differences, flushes on `pagehide`, and lets a change still waiting to be
written win over a remote event.

### Send

A sending button (`@ToAssistant(message, context)`, or a Button with no action) does two things: it writes the
card's latest state with `sent: true`, and it posts the person's own message through the normal send path. The
message is visible text, with no hidden metadata:

```
Go with this one

> Tomorrow's look: look = Cobalt merino, accent = #c74b7a
```

A `context`, when the Agent gave one, follows the values on the same line, bounded to 200 characters. User-typed
text never renders host blocks, so nothing in the bubble is executable.

### What the Agent sees

`CardContext` mirrors `ReactionContext`:

- A cursor `cards_noted` on the discussion entity, advanced once RedCompute admitted the turn.
- `BuildDeltaContext` adds one line per card changed since the cursor, the latest state only, for example:
  `Laurent set the card "Tomorrow's look" on your latest message: look = Cobalt merino, accent = #c74b7a (not sent)`.
  The status is `(not sent)`, `(sent with their message)` or `(sent earlier, changed since)`.
- The full context gets a `Cards changed since your last message:` section.
- Values use the chat's own formatter rules: at most 12 entries, values truncated at 80 characters. The whole body
  is neutralized like every context body, so a value cannot close or open a Nova tag.
- It is fold-only. A card change never starts, steers or debounces a turn. Only Send does, through the normal
  message path.

### Teaching the capability: Skill, Protocol and pointers

An Agent only uses a capability it knows about, so teaching it is part of the feature. Three layers, from deep to
always-on.

**1. The `interactive-cards` Skill** (`seeds/skills/interactive-cards/`, the full manual, read on demand). It
describes the capability carefully:

- What a card is for, and when prose is better. Prose comes first; a card is for choosing, comparing, tuning or
  exploring that is easier by hand than in words.
- How the person's choices come back:
  - draft state in the next context line, readable on demand through `GET cards`;
  - Send as a turn with values;
  - unsent state is where they left it, never an answer.
- The authoring contract:
  - the component signatures, generated from `leaf-cards@1` by `library.prompt()`;
  - OpenUI syntax, `$variables`, expressions and built-in functions;
  - allowed actions;
  - no `Query`/`Mutation`.
- Voice:
  - one card per decision;
  - titles and labels in the person's language;
  - `@ToAssistant` messages written as if the person typed them.
- Media: plain markdown for showing a single thing; `Image`/`Gallery`/`Audio`/`Video`/`Entity` inside a card only
  when it is part of a choice or a composition.
- Worked examples, including the outfit picker and a decision card, plus a short troubleshooting section built from
  the structured parser errors.

A drift test regenerates the signature section from the library and fails when the seed is stale. These rules
replace the stock inline-mode rules, which were written for editing dashboards.

**2. The `cards` Protocol** (`seeds/protocols/cards.md`, always on). Protocol seeds become plugin-owned
`agent-protocol` entities that Agents select, and they render as titled blocks after the Output Protocol, as
"Reactions" and "I Need You" do today (`AgentProtocols.Render`). It is a few lines:

- when a card helps and that prose stays the default;
- that unsent choices reach the Agent as context and are not answers;
- that the full contract is in the `interactive-cards` Skill.

It is selected by default for Nova Agents, with a test beside `AgentProtocolTests` that checks its frontmatter and
its pointer to the Skill.

**3. Pointers from the generic layers.**

- The `leaf-foundations` Skill seed gets a short "Chat output" entry that names cards, the Skill and the media
  rule, so any Leaf Agent that reads the foundations discovers the capability.
- The Agent Capabilities text, which today carries the "Image output rule", gains one sentence: images stay inline
  markdown, and interactive choices use a card (see `interactive-cards`). For the live Nova Agent this changes
  through its entity contract. For new Agents, phase 3 locates the source of the default Agent seed (it is not a
  tracked file in the redleaf repository, only in release outputs) and changes it there.

The Code session's Skills come from its repository, not from Nova, so Code Agents learn cards only when their own
Agent selects the Skill. That is deliberate: Code renders cards from day one but is not encouraged to author them
until we want it to.

### Native questions

`QuestionCard` keeps its protocol: the provider's pause, `requestId`, positional `answers` and `response`, posted
to `/question`. Only its rendering changes to `cards/components`: `Choice`/`MultiChoice` rows, `TextField` for
"Other" and free text, the same buttons and spacing as cards. `QuestionOption` gains an optional `image` (and
`preview` if a provider supplies one). When options carry images they render as `ImageChoice`. A visible
"Decline" sends the `decline` field the payload already supports. Nova and Code both inherit the change through chat.

### Media and embeds

The chat renderer intercepts plain media markdown and draws it with the library, so authoring stays simple and the
look is shared:

- Markdown `img` and video links map to `Image`/`Video` through the existing `img` override in
  `useMarkdownComponents`. Consecutive image-only paragraphs become one `Gallery`.
- Audio parts map to `Audio`, which keeps the avatar ring of `AudioPlayerWidget` but is built on ui `AudioPlayer`.
- Lone-link entity paragraphs map to `Entity` over `EntityCard`.
- The lightbox becomes ui `MediaViewer`.

Authoring formats do not change, and nothing in stored transcripts changes.

### Safety summary

- **What renders a card.** Agent-authored text only. User text and pasted content never execute.
- **What a card can do.** It can change only local state, send the person's own turn when they click, or open an
  http(s) link in a new tab. No data access and no writes.
- **Who writes card state.** The person only. Agents read.
- **Supply chain.**
  - Pin `@openuidev/react-lang` and `@openuidev/lang-core` to exact versions.
  - Block their install scripts in the workspace and set `OPENUI_TELEMETRY_DISABLED=1` in build environments.
  - Set OpenUI's devtools auto-mount flag from the package itself (`cards/devtools-guard.ts`), so no host and no
    build mode can fetch the CDN bundle, with no per-host Vite alias to forget.
  - Review each upgrade's diff before taking it.

## Implementation plan

Each stream gets its own branch and Code worktree. Shared-package work lands before host work that consumes it.

### Phase 0: dependency intake

Repo: redbamboo-packages · `feature/interactive-cards`.

- Add pinned `@openuidev/react-lang` (and `zod` if not already present) to `packages/chat`.
- Block lifecycle scripts for `@openuidev/*` (pnpm `allowBuilds`), document the telemetry variable, and suppress
  the devtools widget from the package (see Safety).
- Measure the minified and gzipped bundle delta in Nova and Code builds and set a budget.

Acceptance:

- A clean install runs no OpenUI script.
- A dev server makes no request to jsdelivr (checked in a Playwright network log).
- The bundle delta is recorded.

### Phase 1: leaf-cards@1 library

Repo: redbamboo-packages.

- Build the plain components and OpenUI definitions for the first set, plus the `ColorField` popover (extract
  `PropertyColor`'s popover) and a new `ImageChoice`.
- Tests:
  - a schema lint (no styling props);
  - golden fixtures (one program per component);
  - a cold-generation fixture (the Sonnet picker);
  - a Playwright matrix: every component in light, dark, low and high contrast, plus a cozy pass on a cozy
    backdrop. This is the first cozy test in the repo.

Acceptance: all green, plus screenshots reviewed by Laurent.

### Phase 2: host block and identity

Repo: redbamboo-packages.

- Add `messageKey`, `blockKey`, `streaming` and `resolveMediaSrc` to `ChatBlockProps`, with `HostBlockScope` in `ChatMessage`.
- Add a built-in `openui-lang` renderer in chat using the `CardHost` contract, with stable renderer identity, state
  restore, streaming (inputs disabled until the stream ends) and an error policy. A broken card shows a small
  "this card couldn't render" with its source collapsed, never a blank space.

Acceptance:

- The SSR test in `chat/tests/host-blocks` covers keys.
- A Playwright test proves state survives a parent re-render, a stream and a reload. It must also prove that a
  segmented message gives the same `messageKey` live and after reload.

### Phase 3: Nova persistence, context and prompt

Repo: nova · `feature/interactive-cards`.

- Backend:
  - the `card-states` stream and the three routes, with the human-only writer check, size caps and revisions;
  - the `discussion.card-state` event;
  - `CardContext` with the `cards_noted` cursor, wired into `BuildDeltaContext` and the full context;
  - the `sentAt` stamp and card metadata on Send turns;
  - tests modelled on `ReactionContextTests`.
- Web: the `CardHost` implementation (preload on discussion open, debounced save, WebSocket sync, Send through the
  discussion message path) and the values chip on user bubbles.
- Teaching the capability:
  - the `interactive-cards` Skill seed with its drift test;
  - the `cards` Protocol seed, selected by default, with its test;
  - the `leaf-foundations` pointer;
  - the Capabilities sentence on the Nova Agent entity and in the default Agent seed.

Acceptance, in a disposable test host:

- Two browser clients see the same card state.
- A change without Send appears in the Agent's next context line.
- Send produces one user turn with values.
- An Agent execution cannot write card state.

### Phase 4: question card on shared components

Repos: redbamboo-packages, then nova and codered for any wiring.

- Re-render `QuestionCard` with `cards/components`, add the optional `image`/`preview` on options and the Decline
  action, and keep the protocol and both hosts' request shapes unchanged.

Acceptance: the existing `question-card` tests pass, and new Playwright cases cover single, multi, Other, free
text, images and Decline in Nova and Code.

### Phase 5: media and embeds

Repo: redbamboo-packages.

- Map markdown images and videos, audio parts and entity embeds to the library's media components.
- Move the lightbox to `MediaViewer`, and rebuild the `AudioPlayerWidget` look on `AudioPlayer`.

Acceptance: visual parity screenshots for every existing media form, with the artifacts-panel and media-overlays
tests green.

### Phase 6: live acceptance and rollout

- After each merge, rebuild through the canonical path.
- Verify in the real Nova:
  - cozy and non-cozy;
  - light and dark;
  - a card written by Nova in a real discussion;
  - reload and a second device;
  - the next-turn context line;
  - Send;
  - a native question in Code.
- Enable the Skill on Nova.
- Watch for a week before considering `Query` (read-only, allowlisted, the person's own browser session) as a
  separate design.

### Order and size

Phases 0 to 2 are one focused packages stream, roughly the size of the reactions feature on the client side.
Phase 3 is comparable to reactions on the backend (8 to 12 files plus tests). Phases 4 and 5 are independent of
each other once phase 1 lands, and can run in parallel worktrees.

## Decisions

Settled with Laurent on 2026-12-07:

1. **Library home.** `@redbamboo/chat/src/cards`.
2. **Images.** Images inside cards follow the same policy as markdown images. Markdown images are intercepted and
   rendered by the library's media components.
3. **Name.** "Cards". There is no user-facing toggle, so no product branding is needed. The name is used only where
   something must be called something: the `cards` Protocol, the `interactive-cards` Skill, `chat/src/cards`, and
   `leaf-cards` as the library id. The feature is not named after OpenUI, which is a dependency we could replace.
   The fence language stays `openui-lang`, because that is what the language's own tooling and prompt use.
4. **Reactions bug.** It is fixed on its own branch, separately from this stream.
