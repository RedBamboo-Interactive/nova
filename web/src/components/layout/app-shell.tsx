import { useUiText } from "../../localization"
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react"
import { useNavigate } from "react-router-dom"
import { useCommand } from "@redbamboo/utility"
import { DiscussionSearchOpenContext, SearchOverlay } from "../../components/discussion/search-overlay"
import { NewDiscussionPicker } from "../../components/new-discussion-picker"
import { useLocalSettings } from "../../hooks/use-local-settings"
import { getAdjacentSidebarDiscussion } from "../../lib/discussion-navigation"
import { DiscussionSelectorContext, type SelectDiscussion } from "../../lib/discussion-selector"
import { useDisc, useNovaAgents, useSidebarGrouping } from "../../App"
import { OPEN_CHAT_STATE } from "../../lib/new-discussion-draft"
import { askInDialog, askRequests } from "../../lib/ask-requests"
import { novaExecution } from "../../lib/api"

/**
 * Discussion commands live at the Nova shell level so Ctrl+N etc. remain available
 * throughout Nova's chat routes.
 */
function DiscussionCommands({ navigate, openDiscussion, onNewDiscussion }: {
  navigate: (path: string) => void
  openDiscussion: SelectDiscussion
  onNewDiscussion: () => void
}) {
  const { t: uiText } = useUiText()
  const {
    discussions,
    activeDiscussion,
    activeDiscussionId,
    isStreaming,
    archiveDiscussion,
    interruptDiscussion,
  } = useDisc()
  const { agentFilter } = useLocalSettings()
  const { grouping, groupSort, collapsedGroups } = useSidebarGrouping()

  useCommand("nova-new-discussion", {
    label: uiText("newDiscussion"),
    description: uiText("startANewDiscussionAndOpenIt"),
    group: "Discussions",
    shortcut: "Ctrl+N",
    keywords: ["start", "create", "new", "chat"],
    action: onNewDiscussion,
  })

  useCommand("nova-switch-discussion", {
    label: uiText("nextDiscussion"),
    description: uiText("cycleToTheNextDiscussionInThe"),
    group: "Discussions",
    shortcut: "Alt+ArrowDown",
    keywords: ["switch", "cycle", "next", "tab"],
    action: () => {
      const next = getAdjacentSidebarDiscussion(discussions, activeDiscussionId, 1, agentFilter, grouping.view, collapsedGroups, groupSort)
      if (next) openDiscussion(next.id)
    },
  })

  useCommand("nova-switch-discussion-prev", {
    label: uiText("previousDiscussion"),
    description: uiText("cycleToThePreviousDiscussionInThe"),
    group: "Discussions",
    shortcut: "Alt+ArrowUp",
    keywords: ["switch", "cycle", "previous", "prev", "tab"],
    action: () => {
      const prev = getAdjacentSidebarDiscussion(discussions, activeDiscussionId, -1, agentFilter, grouping.view, collapsedGroups, groupSort)
      if (prev) openDiscussion(prev.id)
    },
  })

  useCommand("nova-close-discussion", {
    label: uiText("closeDiscussion"),
    description: uiText("closeTheActiveDiscussionAndStopIts"),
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
    label: uiText("interruptResponse"),
    description: uiText("stopTheCurrentResponseInTheActive"),
    group: "Discussions",
    keywords: ["stop", "cancel", "interrupt", "abort", "escape"],
    enabled: isStreaming,
    action: () => {
      if (activeDiscussionId) interruptDiscussion(activeDiscussionId)
    },
  })

  useCommand("nova-export-conversations", {
    label: uiText("exportConversations"),
    description: uiText("downloadTheLast7DaysOfConversations"),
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
  const { t: uiText } = useUiText()
  useCommand("nova-search-conversations", {
    label: uiText("searchDiscussions2"),
    description: uiText("searchDiscussionTitlesAndMessagesWithAgent"),
    group: "Discussions",
    shortcut: "Ctrl+Shift+F",
    keywords: ["search", "find", "conversations", "history"],
    action: onOpen,
  })
  return null
}

function AppDiscussionSearch({ onClose, onNavigate }: { onClose: () => void; onNavigate: (id: string) => void }) {
  const { agents } = useNovaAgents()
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

  // The chat on screen opens a discussion exactly as a click on its row does.
  const chatSelector = useRef<SelectDiscussion | null>(null)
  const openDiscussion = useCallback((id: string) => {
    if (chatSelector.current) chatSelector.current(id)
    else void navigate(`/apps/nova/chat/${id}`)
  }, [navigate])

  const openSearch = useCallback(() => setSearchOpen(true), [])
  // One New Discussion dialog at a time: a page's Ask has its own, in Nova's shell service.
  const openPicker = useCallback(() => {
    if (!askInDialog(askRequests.getSnapshot())) setPickerOpen(true)
  }, [])
  useLayoutEffect(() => pickerOpen ? askRequests.holdForPageDialog() : undefined, [pickerOpen])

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
      <DiscussionCommands navigate={navigate} openDiscussion={openDiscussion} onNewDiscussion={openPicker} />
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
        <DiscussionSelectorContext.Provider value={chatSelector}>
          <main className="flex-1 min-h-0 overflow-hidden">{children}</main>
        </DiscussionSelectorContext.Provider>
      </DiscussionSearchOpenContext.Provider>
    </div>
  )
}
