import { useState, useEffect, useCallback } from "react"
import { useNavigate } from "react-router-dom"
import { useCommand } from "@redbamboo/utility"
import { DiscussionSearchOpenContext, SearchOverlay } from "../../components/discussion/search-overlay"
import { NewDiscussionPicker } from "../../components/new-discussion-picker"
import { useAgents } from "../../hooks/use-agents"
import { useLocalSettings } from "../../hooks/use-local-settings"
import { getAdjacentSidebarDiscussion } from "../../lib/discussion-navigation"
import { useDisc, useSidebarGrouping } from "../../App"
import { OPEN_CHAT_STATE } from "../../lib/new-discussion-draft"
import { novaExecution } from "../../lib/api"

/**
 * Discussion commands live at the Nova shell level so Ctrl+N etc. remain available
 * throughout Nova's chat routes.
 */
function DiscussionCommands({ navigate, onNewDiscussion }: { navigate: (path: string) => void; onNewDiscussion: () => void }) {
  const {
    discussions,
    activeDiscussion,
    activeDiscussionId,
    isStreaming,
    archiveDiscussion,
    interruptDiscussion,
  } = useDisc()
  const { agentFilter, collapsedDiscussionGroups } = useLocalSettings()
  const { grouping, groupSort } = useSidebarGrouping()

  useCommand("nova-new-discussion", {
    label: "New Discussion",
    description: "Start a new discussion and open it in the chat panel",
    group: "Discussions",
    shortcut: "Ctrl+N",
    keywords: ["start", "create", "new", "chat"],
    action: onNewDiscussion,
  })

  useCommand("nova-switch-discussion", {
    label: "Next Discussion",
    description: "Cycle to the next discussion in the sidebar",
    group: "Discussions",
    shortcut: "Alt+ArrowDown",
    keywords: ["switch", "cycle", "next", "tab"],
    action: () => {
      const next = getAdjacentSidebarDiscussion(discussions, activeDiscussionId, 1, agentFilter, grouping.view, collapsedDiscussionGroups, groupSort)
      if (next) navigate(`/apps/nova/chat/${next.id}`)
    },
  })

  useCommand("nova-switch-discussion-prev", {
    label: "Previous Discussion",
    description: "Cycle to the previous discussion in the sidebar",
    group: "Discussions",
    shortcut: "Alt+ArrowUp",
    keywords: ["switch", "cycle", "previous", "prev", "tab"],
    action: () => {
      const prev = getAdjacentSidebarDiscussion(discussions, activeDiscussionId, -1, agentFilter, grouping.view, collapsedDiscussionGroups, groupSort)
      if (prev) navigate(`/apps/nova/chat/${prev.id}`)
    },
  })

  useCommand("nova-close-discussion", {
    label: "Close Discussion",
    description: "Close the active discussion and stop its session",
    group: "Discussions",
    shortcut: "Alt+W",
    keywords: ["close", "archive", "remove"],
    enabled: activeDiscussion?.type === "chat"
      && activeDiscussion.status !== "archived"
      && activeDiscussion.status !== "archiving",
    action: () => {
      if (!activeDiscussionId) return
      const id = activeDiscussionId
      archiveDiscussion(id, { onUndo: () => navigate(`/apps/nova/chat/${id}`) })
      navigate("/apps/nova/chat")
    },
  })

  useCommand("nova-interrupt-discussion", {
    label: "Interrupt Response",
    description: "Stop the current response in the active discussion (Escape in the chat composer does the same)",
    group: "Discussions",
    keywords: ["stop", "cancel", "interrupt", "abort", "escape"],
    enabled: isStreaming,
    action: () => {
      if (activeDiscussionId) interruptDiscussion(activeDiscussionId)
    },
  })

  useCommand("nova-export-conversations", {
    label: "Export Conversations",
    description: "Download the last 7 days of conversations as a markdown file",
    group: "Discussions",
    keywords: ["export", "download", "markdown", "backup", "save"],
    action: async () => {
      const res = await novaExecution.fetch("/api/apps/nova/discussions/export", { credentials: "include" })
      if (!res.ok) return
      const blob = new Blob([await res.text()], { type: "text/markdown" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `nova-conversations-${new Date().toISOString().slice(0, 10)}.md`
      a.click()
      URL.revokeObjectURL(url)
    },
  })

  return null
}

function SearchCommand({ onOpen }: { onOpen: () => void }) {
  useCommand("nova-search-conversations", {
    label: "Search Discussions",
    description: "Search discussion titles and messages, with agent and archive filters",
    group: "Discussions",
    shortcut: "Ctrl+Shift+F",
    keywords: ["search", "find", "conversations", "history"],
    action: onOpen,
  })
  return null
}

function AppDiscussionSearch({ onClose, onNavigate }: { onClose: () => void; onNavigate: (id: string) => void }) {
  const { agents } = useAgents()
  return <SearchOverlay agents={agents} onClose={onClose} onNavigate={onNavigate} />
}

interface Props {
  children: React.ReactNode
}

/**
 * Nova's internal chrome inside the Leaf shell. The shell exposes Chat as Nova's sole
 * listed app section; Workspace and Entities remain canonical RedLeaf surfaces. The
 * hidden Journal route is retained only as a Markdown deep-link reader.
 * This component provides conversation search and discussion commands.
 */
export function AppShell({ children }: Props) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const navigate = useNavigate()
  const { createDiscussion } = useDisc()

  const openSearch = useCallback(() => setSearchOpen(true), [])
  const openPicker = useCallback(() => setPickerOpen(true), [])

  useEffect(() => {
    window.addEventListener("nova:open-new-discussion", openPicker)
    return () => {
      window.removeEventListener("nova:open-new-discussion", openPicker)
    }
  }, [openPicker])

  const handlePickerSelect = useCallback(async (agentId: string, qualityTier: string, provider?: string, nodeId?: string | null) => {
    const d = await createDiscussion(agentId, qualityTier, provider, nodeId ? { nodeId } : undefined)
    if (d) navigate(`/apps/nova/chat/${d.id}`)
  }, [createDiscussion, navigate])

  return (
    <div className="flex flex-col h-full min-h-0">
      <DiscussionCommands navigate={navigate} onNewDiscussion={openPicker} />
      <SearchCommand onOpen={openSearch} />
      <NewDiscussionPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={handlePickerSelect}
      />
      {searchOpen && (
        <AppDiscussionSearch onClose={() => setSearchOpen(false)} onNavigate={(id) => {
          setSearchOpen(false)
          navigate(`/apps/nova/chat/${id}`, { state: OPEN_CHAT_STATE })
        }} />
      )}
      <DiscussionSearchOpenContext.Provider value={openSearch}>
        <main className="flex-1 min-h-0 overflow-hidden">{children}</main>
      </DiscussionSearchOpenContext.Provider>
    </div>
  )
}
