import React, { Suspense, lazy, useEffect, useState, type DragEvent } from "react"
import { createRoot } from "react-dom/client"
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom"
import { DockFrame, DockHost, Icon } from "@redbamboo/ui"
import { AppShell, AuthProvider, BreadcrumbLabelProvider, WsEventProvider, type LeafAppPlugin } from "@redbamboo/utility"
import "./fixture.css"

// The built plugin, loaded as RedLeaf loads it: a Module Federation remote on the shell's own React and UI.
const nova = () => import("nova").then(module => (module as { plugin: LeafAppPlugin }).plugin)
const NovaPage = lazy(async () => ({ default: (await nova()).Page! }))
const NovaServices = lazy(async () => ({ default: (await nova()).shellServices!["floating-chat-controller"]! }))

const ROWS = [["Rent", "1 Nov", "Home", "1'980"], ["Orchard Market", "3 Nov", "Groceries", "164"], ["Rail pass", "5 Nov", "Transport", "88"], ["Lakeside Telecom", "8 Nov", "Bills", "72"], ["Paper & Pine", "14 Nov", "Shopping", "215"]]

/** Any page's side of the contract: say what it is about, and fall back to the link when nobody takes it. */
function ask(detail: { text?: string; files?: File[] }, navigate: (path: string) => void) {
  const event = new CustomEvent("leaf:ask", { cancelable: true, detail })
  if (window.dispatchEvent(event)) navigate(`/apps/nova/chat/new?draft=${encodeURIComponent(detail.text ?? "")}`)
}

function SpendingPage() {
  const navigate = useNavigate()
  const draft = "About the page Spending: "
  const drop = (event: DragEvent) => {
    event.preventDefault()
    ask({ text: "Read this statement into Movements on the page Spending.", files: [...event.dataTransfer.files] }, navigate)
  }
  return (
    <div data-testid="page" className="h-full overflow-auto p-8" onDragOver={event => event.preventDefault()} onDrop={drop}>
      <div className="flex items-center gap-4">
        <div className="flex-1"><h1 className="text-2xl font-semibold text-contrast">Spending</h1><p className="text-sm text-text-muted">Example account</p></div>
        <button type="button" onClick={() => ask({ text: draft }, navigate)} className="flex items-center gap-2 rounded-md bg-overlay-10 px-3 py-1.5 text-sm">
          <Icon name="ph-bold ph-chat-circle" /> Ask
        </button>
      </div>
      <table className="mt-6 w-full rounded-lg bg-card text-sm">
        <thead><tr className="text-left text-text-muted">{["What", "Date", "Category", "Amount"].map(name => <th key={name} className="p-3 font-normal">{name}</th>)}</tr></thead>
        <tbody>{ROWS.map(row => <tr key={row[0]} className="border-t border-border-subtle">{row.map(cell => <td key={cell} className="p-3">{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

function Shell() {
  const location = useLocation()
  const navigate = useNavigate()
  const inNova = location.pathname.startsWith("/apps/nova")
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 1023px)").matches)
  useEffect(() => {
    const query = matchMedia("(max-width: 1023px)")
    const update = () => setNarrow(query.matches)
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }, [])
  const apps = [
    { id: "workspace", name: "Workspace", icon: "ph-bold ph-dots-six", onSelect: () => navigate("/apps/workspace") },
    { id: "nova", name: "Nova", icon: "ph-bold ph-star", onSelect: () => navigate("/apps/nova") },
  ]
  return (
    <AppShell config={{ name: "Fixture", version: "0", description: "", icon: "ph-bold ph-leaf", brand: { icon: "ph-bold ph-leaf", nameParts: ["Fix", "ture"], accentClass: "text-primary" }, links: [] } as never}
      switcherApps={apps as never} activeApp={apps[inNova ? 1 : 0] as never} appSwitcherStyle="dropdown">
      <DockHost layoutId={inNova ? "nova" : "workspace"} storagePrefix="fixture:dock" enabled={!narrow}>
        <DockFrame>
          <main className="relative h-full overflow-hidden">
            <Suspense fallback={null}>
              <Routes>
                <Route path="/apps/nova/*" element={<NovaPage />} />
                <Route path="*" element={<SpendingPage />} />
              </Routes>
            </Suspense>
          </main>
        </DockFrame>
        <Suspense fallback={null}><NovaServices /></Suspense>
      </DockHost>
    </AppShell>
  )
}

createRoot(document.getElementById("root")!).render(
  <AuthProvider>
    <BrowserRouter>
      <BreadcrumbLabelProvider>
        <WsEventProvider url={() => `ws://${location.host}/ws`}><Shell /></WsEventProvider>
      </BreadcrumbLabelProvider>
    </BrowserRouter>
  </AuthProvider>,
)
