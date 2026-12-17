import { Navigate, type RouteObject } from "react-router-dom"
import { translateUi } from "./localization"
import { ChatView } from "./panels/ChatView"
import { MemoryPanel } from "./panels/MemoryPanel"
import { NewDiscussionRoute } from "./panels/NewDiscussionRoute"

export function createRoutes(discussionCrumb: (id: string) => string): RouteObject[] {
  return [
    { index: true, element: <Navigate to="chat" replace /> },
    {
      path: "chat",
      handle: { crumb: translateUi("nav.chat"), icon: "ph-bold ph-chat-circle" },
      children: [
        { index: true, element: <ChatView /> },
        // Before :discussionId: "new" opens a fresh discussion with an optional unsent draft.
        {
          path: "new",
          handle: { crumb: translateUi("newDiscussion2") },
          element: <NewDiscussionRoute />,
        },
        // Before :discussionId, for the same reason. It is the same view as a discussion, so going
        // between them keeps the chat's state, exactly as going between Live and Heartbeat does.
        {
          path: "journal/:date?",
          handle: { crumb: translateUi("journal") },
          element: <ChatView />,
        },
        {
          path: ":discussionId",
          handle: { crumb: (params: Record<string, string>) => discussionCrumb(params.discussionId) },
          element: <ChatView />,
        },
      ],
    },
    {
      path: "journal/*",
      handle: { crumb: translateUi("memory"), icon: "ph-bold ph-book-open-text" },
      element: <MemoryPanel />,
    },
    { path: "*", element: <Navigate to="/apps/nova/chat" replace /> },
  ]
}
