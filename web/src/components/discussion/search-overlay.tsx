import { getLocaleFormatter, useUiTranslation } from "@redbamboo/ui"
import { translateUi } from "../../localization"
import { createContext, Fragment, useEffect, useId, useRef, useState } from "react"
import {
  Button, Dialog, DialogContent, DialogHeader, DialogSearchField, DialogTitle, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@redbamboo/ui"
import { api } from "../../lib/api"
import { createDiscussionTitleResolver } from "../../lib/discussion-display-title"
import { useDiscussionDisplayDay } from "./discussion-display-day"
import type { AgentInfo, DiscussionInfo } from "../../lib/types"
import { AgentAvatar } from "../agent-picker"

interface Highlight {
  start: number
  length: number
}

interface SearchResult {
  discussionId: string
  title?: string | null
  titleMatch?: boolean
  status?: string | null
  lastActivity?: string | null
  snippets: Array<{ role: string; snippet: string; highlights?: Highlight[] }>
  discussion?: DiscussionInfo
}

interface SearchResponse {
  results: SearchResult[]
  hasMore: boolean
}

interface FilterOption {
  value: string
  label: string
  icon: string
  agent?: AgentInfo
}

const SEARCH_SCOPE = [
  { value: "all", get label() { return translateUi("titlesAndMessages") }, icon: "ph-magnifying-glass" },
  { value: "titles", get label() { return translateUi("titlesOnly") }, icon: "ph-text-aa" },
  { value: "messages", get label() { return translateUi("messagesOnly") }, icon: "ph-chat-circle-text" },
]
const STATUS = [
  { value: "", get label() { return translateUi("anyStatus") }, icon: "ph-list-bullets" },
  { value: "open", get label() { return translateUi("open") }, icon: "ph-folder-open" },
  { value: "archived", get label() { return translateUi("archived") }, icon: "ph-archive" },
]
const ALL_AGENTS = { value: "", get label() { return translateUi("allAgents") }, icon: "ph-users" }

export const DiscussionSearchOpenContext = createContext<(() => void) | null>(null)

function OptionLabel({ option }: { option: FilterOption }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {option.agent?.avatarUrl
        ? <AgentAvatar key={option.agent.avatarUrl} agent={option.agent} size={16} decorative />
        : <i aria-hidden="true" className={`ph-bold ${option.icon} w-4 shrink-0 text-center text-muted-foreground`} />}
      <span className="truncate">{option.label}</span>
    </span>
  )
}

function SearchFilter({ label, options, value, onChange }: {
  label: string
  options: FilterOption[]
  value: string
  onChange: (value: string) => void
}) {
  const id = useId()
  const selected = options.find(option => option.value === value) ?? options[0]
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">{label}</label>
      <Select value={selected.value} onValueChange={next => { if (typeof next === "string") onChange(next) }}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue><OptionLabel option={selected} /></SelectValue>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} className="min-w-[var(--anchor-width)]">
          {options.map(option => (
            <SelectItem key={option.value} value={option.value} label={option.label}>
              <OptionLabel option={option} />
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function MarkedText({ text, highlights }: { text: string; highlights?: Highlight[] }) {
  let lastEnd = 0
  const parts = highlights?.map(({ start, length }) => {
    if (start < lastEnd || length <= 0 || start + length > text.length) return null
    const before = text.slice(lastEnd, start)
    lastEnd = start + length
    return (
      <Fragment key={start}>
        {before}
        <mark className="rounded-sm bg-primary-a20 px-px text-contrast">{text.slice(start, lastEnd)}</mark>
      </Fragment>
    )
  })
  return <>{parts}{text.slice(lastEnd)}</>
}

function titleHighlights(text: string, query: string): Highlight[] {
  if (!query) return []
  const haystack = text.toLowerCase()
  const needle = query.toLowerCase()
  const highlights: Highlight[] = []
  for (let start = haystack.indexOf(needle); start >= 0; start = haystack.indexOf(needle, start + needle.length))
    highlights.push({ start, length: needle.length })
  return highlights
}

function formatActivity(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return translateUi("today")
  return getLocaleFormatter().date(date, {
    day: "numeric", month: "short", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  })
}

interface Props {
  agents: readonly AgentInfo[]
  onClose: () => void
  onNavigate: (discussionId: string) => void
}

export function SearchOverlay({ agents, onClose, onNavigate }: Props) {
  return (
    <Dialog open onOpenChange={next => { if (!next) onClose() }}>
      <SearchContent agents={agents} onNavigate={onNavigate} />
    </Dialog>
  )
}

function SearchContent({ agents, onNavigate }: Pick<Props, "agents" | "onNavigate">) {
  const { t: uiText, language } = useUiTranslation("nova")
  const [query, setQuery] = useState("")
  const [scope, setScope] = useState("all")
  const [agent, setAgent] = useState("")
  const [status, setStatus] = useState("")
  const [retry, setRetry] = useState(0)
  const [completed, setCompleted] = useState<{ key: string; data: SearchResponse | null }>()
  const inputRef = useRef<HTMLInputElement>(null)
  const q = query.trim()
  const activeAgent = agents.some(candidate => candidate.id === agent) ? agent : ""
  const params = new URLSearchParams({ q, scope, limit: "20" })
  if (activeAgent) params.set("agent", activeAgent)
  if (status) params.set("status", status)
  const requestQuery = params.toString()
  const requestKey = `${requestQuery}:${retry}`

  useEffect(() => {
    if (q.length < 2) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const data = await api.get<SearchResponse>(`/api/apps/nova/discussions/search?${requestQuery}`, controller.signal)
        if (!controller.signal.aborted) setCompleted({ key: requestKey, data })
      } catch {
        if (!controller.signal.aborted) setCompleted({ key: requestKey, data: null })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q.length, requestKey, requestQuery])

  const current = completed?.key === requestKey ? completed : undefined
  const results = current?.data?.results ?? []
  const now = useDiscussionDisplayDay()
  const titleOf = createDiscussionTitleResolver(results.flatMap(result => result.discussion ? [result.discussion] : []), { now, locale: language, dailyLabel: uiText("dailyDiscussion") })
  const agentOptions = [ALL_AGENTS, ...agents.map(item => ({
    value: item.id, label: item.name, icon: "ph-user", agent: item,
  }))]
  const filtered = scope !== "all" || activeAgent !== "" || status !== ""
  const placeholder = uiText(scope === "titles" ? "searchTitlesPlaceholder"
    : scope === "messages" ? "searchMessagesPlaceholder" : "searchAllPlaceholder")

  function resetFilters() {
    setScope("all")
    setAgent("")
    setStatus("")
  }

  return (
    <DialogContent initialFocus={inputRef} data-modal="discussion-search" className="gap-3 sm:gap-4 sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle className="text-contrast">{uiText("searchDiscussions")}</DialogTitle>
      </DialogHeader>
      <DialogSearchField className="shrink-0">
        <input ref={inputRef} aria-label={uiText("searchQuery")} maxLength={200}
          className="w-full min-w-0 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
          placeholder={placeholder} value={query} onChange={event => setQuery(event.target.value)} />
        {query && (
          <Button variant="ghost" size="icon-xs" aria-label={uiText("clearSearch")}
            onClick={() => { setQuery(""); inputRef.current?.focus() }}>
            <i className="ph-bold ph-x" aria-hidden="true" />
          </Button>
        )}
      </DialogSearchField>
      <div className="grid shrink-0 grid-cols-2 gap-2.5 sm:grid-cols-[1.45fr_1fr_1fr]">
        <div className="col-span-2 min-w-0 sm:col-span-1">
          <SearchFilter label={uiText("searchIn")} options={SEARCH_SCOPE} value={scope} onChange={setScope} />
        </div>
        <SearchFilter label={uiText("agent")} options={agentOptions} value={activeAgent} onChange={setAgent} />
        <SearchFilter label={uiText("status")} options={STATUS} value={status} onChange={setStatus} />
      </div>
      <div className="flex min-h-0 flex-col border-t border-border pt-2">
        <div className="flex min-h-8 shrink-0 items-center justify-between gap-2 px-1 pb-1.5 text-xs text-muted-foreground">
          <span role="status">
            {q.length < 2 ? uiText("enterAtLeast2Characters") : !current ? uiText("searching") : !current.data
              ? uiText("couldntSearchDiscussions") : current.data.hasMore ? uiText("showingTheFirstDiscussions", { v0: results.length })
              : results.length === 0 ? uiText("noMatchingDiscussions") : `${results.length} ${results.length === 1 ? "discussion" : "discussions"}`}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {current?.data === null && q.length >= 2 && (
              <Button variant="ghost" size="xs" onClick={() => setRetry(value => value + 1)}>{uiText("retry")}</Button>
            )}
            {filtered && <Button variant="ghost" size="xs" onClick={resetFilters}>{uiText("resetFilters")}</Button>}
          </div>
        </div>
        <div className="min-h-0 overflow-y-auto" aria-busy={q.length >= 2 && !current}>
          {q.length >= 2 && results.map(result => {
            const title = (result.discussion ? titleOf(result.discussion) : result.title) || "Untitled discussion"
            const owner = agents.find(item => item.id === result.discussion?.agentId)?.name
            const archived = result.status === "archived" || result.status === "archiving"
            const snippet = result.snippets[0]
            const activity = result.lastActivity ? formatActivity(result.lastActivity) : ""
            return (
              <button key={result.discussionId} type="button" data-slot="conversation-search-result"
                data-conversation-id={result.discussionId} onClick={() => onNavigate(result.discussionId)}
                className="flex w-full items-start gap-3 rounded-lg px-2.5 py-2.5 text-left hover:bg-overlay-8 focus-visible:bg-overlay-8 focus-visible:outline-2 focus-visible:outline-ring">
                <i aria-hidden="true" className={`ph-bold ${archived ? "ph-archive" : "ph-chat-circle"} mt-0.5 w-4 shrink-0 text-center text-muted-foreground`} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-contrast" title={title}>
                    <MarkedText text={title} highlights={result.titleMatch ? titleHighlights(title, q) : undefined} />
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground sm:hidden">
                    {[owner, archived && "Archived", activity].filter(Boolean).join(" · ")}
                  </span>
                  {(owner || archived) && <span className="mt-0.5 hidden truncate text-xs text-muted-foreground sm:block">
                    {[owner, archived && "Archived"].filter(Boolean).join(" · ")}
                  </span>}
                  {snippet && scope !== "titles" && (
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      <MarkedText text={snippet.snippet} highlights={snippet.highlights} />
                    </span>
                  )}
                </span>
                {activity && <span className="mt-0.5 hidden shrink-0 text-xs text-muted-foreground sm:block">{activity}</span>}
              </button>
            )
          })}
        </div>
      </div>
    </DialogContent>
  )
}
