# Ask from any page

A page in any Leaf app can ask for a discussion about itself. The person picks the Agent in the ordinary New
Discussion dialog, and the discussion opens as an ordinary pinned pane beside the page.

## Contract

The page dispatches one cancelable event on the main window:

```ts
const event = new CustomEvent("leaf:ask", { cancelable: true, detail: { text, files } })
if (window.dispatchEvent(event)) navigate(`/apps/nova/chat/new?draft=${encodeURIComponent(text)}`)
```

| `detail` | |
| --- | --- |
| `text?: string` | A draft that already names the page. Plain text, cleaned and capped like a linked draft (2,000 characters). |
| `files?: File[]` | Files dropped on the page. |

Nova calls `preventDefault()` when it takes the request, so `dispatchEvent` returns `false`. When it returns
`true` nobody took it, and the page falls back to the link. That is the whole contract: the page knows nothing
else about Nova, and Nova knows nothing about pages.

## What Nova does

`NovaAskService` listens in Nova's `floating-chat-controller` shell service, so it answers in every app.

1. It opens `NewDiscussionPicker`. Cancel leaves nothing behind.
2. Go creates the discussion and pins it in the first free anchor slot. The current app stays on screen.
3. The draft and files wait in the composer, which has the focus. Nothing is sent. The files go in through the
   composer's own attachment input, so its upload, limits, errors and Retry apply.
4. With no free slot, on a narrow screen, in a secondary window or on a shell that doesn't host the panes, the
   discussion opens in Nova with the same draft and files. A pinned discussion is never replaced.

Asks are handled one at a time. One with the same text and files as an ask still open is the same ask. If the
creation fails, the error is shown and the dialog comes back with the ask intact; Go with the same choices
reuses the idempotency key. Nova's page keeps its own New Discussion dialog, and the two never open together.

## Verification

`web/tests/ask-from-page/run.cjs` drives the built plugin in a small shell with stubbed routes. Run
`pnpm build:pkg` first, and set `REDLEAF_SCRATCH_DIR`.
