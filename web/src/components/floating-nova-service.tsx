import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useNavigate } from "react-router-dom"
import { dispatchGlobalPushToTalk, fetchTranscriptPayload, usePushToTalkSettings, type TranscriptPayloadLoader, type TranscriptPayloadRef } from "@redbamboo/chat"
import { ContextMenuHost, DockHost, Toaster, UiEnvironmentProvider } from "@redbamboo/ui"
import {
  notifyUiSurfaceChanged,
  registerUiSurface,
  ShellLayerOutlet,
  useWsSubscribeByType,
  type UiSurfaceActionResult,
  type UiSurfaceSnapshot,
  type UiSurfaceState,
} from "@redbamboo/utility"
import { NovaRuntimeProvider, useDisc } from "../App"
import { ChatView } from "../panels/ChatView"
import { NewDiscussionPicker } from "./new-discussion-picker"
import {
  getFloatingNovaSupport,
  type FloatingNovaWindow,
} from "./floating-nova-support"
import { FLOATING_NOVA_NAVIGATION_EVENT, FLOATING_NOVA_SHORTCUT, type FloatingNovaNavigationAction } from "../lib/floating-navigation"
import {
  GLOBAL_INPUT_EVENT_TYPE,
  GLOBAL_INPUT_LEASE_ENDPOINT,
  parseGlobalInputEvent,
  type GlobalInputLease,
  type GlobalInputLeaseState,
} from "../lib/global-input"
import { api } from "../lib/api"
import { readFloatingWindowBounds, writeFloatingWindowBounds } from "../lib/floating-window-bounds"
import { resolveFloatingOpenSelection } from "../lib/floating-open-selection"
import {
  FLOATING_NOVA_CAPTURE_CONTEXT_EVENT,
  type FloatingNovaCaptureContextRequest,
} from "../lib/floating-context"
import { createFloatingNovaRoots, mirrorNovaCssTheme } from "../lib/floating-css-scope"
import { getVoiceCallSurface, useVoiceCallSurface } from "../lib/voice-call-surface"
import { VoiceSessionPanel, voiceSessionPanelProps } from "./voice-session-panel"
import { useDiscussionToolFields } from "../hooks/use-discussion-tool-fields"
import { OPEN_CHAT_STATE } from "../lib/new-discussion-draft"

export const FLOATING_NOVA_SURFACE_ID = "nova:floating-chat"
export const FLOATING_NOVA_COMMAND_ID = "nova:float-chat"
export { FLOATING_NOVA_SHORTCUT }

const VOICE_FLOAT_WIDTH = 576
const SELECTED_DISCUSSION_KEY = "nova-floating:selected-discussion"
const TRIGGER_SELECTOR = '[data-ui-surface="nova:floating-chat"][data-ui-action="open"]'

function copyDocumentPresentation(target: Document, scopeRoots: readonly HTMLElement[]): () => void {
  target.title = "Nova"
  const viewport = target.createElement("meta")
  viewport.name = "viewport"
  viewport.content = "width=device-width, initial-scale=1"
  target.head.appendChild(viewport)

  // Styles rendered by a shell layer are mounted again inside the float.
  for (const source of document.head.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style')) {
    const clone = source.cloneNode(true) as HTMLLinkElement | HTMLStyleElement
    if (source instanceof HTMLLinkElement && clone instanceof HTMLLinkElement) clone.href = source.href
    target.head.appendChild(clone)
  }

  const syncRoot = () => {
    target.documentElement.className = document.documentElement.className
    target.documentElement.setAttribute("style", document.documentElement.getAttribute("style") ?? "")
    target.documentElement.lang = document.documentElement.lang
    target.documentElement.dir = document.documentElement.dir
    for (const attribute of Array.from(target.documentElement.attributes)) {
      if (attribute.name.startsWith("data-") && !document.documentElement.hasAttribute(attribute.name))
        target.documentElement.removeAttribute(attribute.name)
    }
    for (const attribute of Array.from(document.documentElement.attributes)) {
      if (attribute.name.startsWith("data-")) target.documentElement.setAttribute(attribute.name, attribute.value)
    }
    target.documentElement.style.height = "100%"
    for (const scopeRoot of scopeRoots) mirrorNovaCssTheme(scopeRoot, document.documentElement)
  }
  syncRoot()
  target.body.className = "h-full min-h-0 overflow-hidden bg-background text-foreground antialiased"
  target.body.style.height = "100%"
  target.body.style.margin = "0"

  const observer = new MutationObserver(syncRoot)
  observer.observe(document.documentElement, { attributes: true })
  return () => observer.disconnect()
}

function FloatingNovaContent({
  selectedDiscussionId,
  globalInputState,
  pushToTalkKey,
  onSelectedDiscussionChange,
  onDock,
}: {
  selectedDiscussionId: string | null
  globalInputState: GlobalInputLeaseState
  pushToTalkKey: string
  onSelectedDiscussionChange: (id: string) => void
  onDock: () => void
}) {
  const { createDiscussion } = useDisc()
  const [pickerOpen, setPickerOpen] = useState(false)

  const handleCreate = useCallback(async (agentId: string, qualityTier: string, provider?: string, nodeId?: string | null) => {
    const discussion = await createDiscussion(agentId, qualityTier, provider, nodeId ? { nodeId } : undefined)
    if (!discussion) return
    setPickerOpen(false)
    onSelectedDiscussionChange(discussion.id)
  }, [createDiscussion, onSelectedDiscussionChange])

  return (
    <div
      className="h-full"
      data-global-push-to-talk={globalInputState}
      data-push-to-talk-key={pushToTalkKey}
    >
      <ChatView
        presentation="floating"
        selectedDiscussionId={selectedDiscussionId}
        onSelectDiscussion={onSelectedDiscussionChange}
        onNewDiscussion={() => setPickerOpen(true)}
        onDock={onDock}
      />
      <NewDiscussionPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={handleCreate}
      />
    </div>
  )
}

export function FloatingNovaService() {
  const navigate = useNavigate()
  const voiceSurface = useVoiceCallSurface()
  const windowOpenedForVoice = useRef(false)
  const microphoneReserved = voiceSurface?.microphoneReserved ?? false
  const support = useMemo(getFloatingNovaSupport, [])
  const { key: pushToTalkKey } = usePushToTalkSettings()
  const [surfaceState, setSurfaceState] = useState<UiSurfaceState>(support.supported ? "closed" : "unsupported")
  const [pipWindow, setPipWindow] = useState<Window | null>(null)
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const [overlayRoot, setOverlayRoot] = useState<HTMLElement | null>(null)
  const [globalInputState, setGlobalInputState] = useState<GlobalInputLeaseState>("inactive")
  const [selectedDiscussionId, setSelectedDiscussionId] = useState<string | null>(() =>
    localStorage.getItem(SELECTED_DISCUSSION_KEY),
  )
  const stateRef = useRef(surfaceState)
  const windowRef = useRef<Window | null>(null)
  const selectedRef = useRef(selectedDiscussionId)
  const openingPromiseRef = useRef<Promise<UiSurfaceActionResult> | null>(null)
  const presentationCleanupRef = useRef<(() => void) | null>(null)
  const globalInputStateRef = useRef(globalInputState)
  const globalInputLeaseRef = useRef<GlobalInputLease | null>(null)

  stateRef.current = surfaceState
  windowRef.current = pipWindow
  selectedRef.current = selectedDiscussionId
  globalInputStateRef.current = globalInputState

  useWsSubscribeByType(GLOBAL_INPUT_EVENT_TYPE, (data) => {
    const event = parseGlobalInputEvent(data)
    const lease = globalInputLeaseRef.current
    const target = windowRef.current?.document
    if (!event || !lease || !target || getVoiceCallSurface()?.microphoneReserved) return
    if (event.key !== pushToTalkKey || !event.leaseIds.includes(lease.leaseId)) return
    dispatchGlobalPushToTalk(target, { key: event.key, pressed: event.pressed })
  })

  useEffect(() => {
    if (!pipWindow || microphoneReserved) {
      globalInputStateRef.current = "inactive"
      setGlobalInputState("inactive")
      return
    }

    let cancelled = false
    let renewTimer: ReturnType<typeof setTimeout> | undefined
    const targetDocument = pipWindow.document

    const setLeaseState = (state: GlobalInputLeaseState) => {
      if (cancelled) return
      globalInputStateRef.current = state
      setGlobalInputState(state)
      notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)
    }

    const releaseLease = (lease: GlobalInputLease | null) => {
      dispatchGlobalPushToTalk(targetDocument, { key: pushToTalkKey, pressed: false })
      if (lease) void api.delete<{ released: boolean }>(`${GLOBAL_INPUT_LEASE_ENDPOINT}/${lease.leaseId}`).catch(() => {})
    }

    const acquireLease = async () => {
      setLeaseState("connecting")
      try {
        const lease = await api.post<GlobalInputLease>(GLOBAL_INPUT_LEASE_ENDPOINT, {
          feature: "push-to-talk",
          key: pushToTalkKey,
          surfaceId: FLOATING_NOVA_SURFACE_ID,
        })
        if (cancelled || pipWindow.closed) {
          releaseLease(lease)
          return
        }
        globalInputLeaseRef.current = lease
        setLeaseState("active")
        renewTimer = setTimeout(renewLease, lease.renewAfterMs)
      } catch {
        setLeaseState("unavailable")
      }
    }

    const renewLease = async () => {
      const lease = globalInputLeaseRef.current
      if (cancelled || !lease) return
      try {
        const renewed = await api.put<GlobalInputLease>(`${GLOBAL_INPUT_LEASE_ENDPOINT}/${lease.leaseId}`)
        if (cancelled || pipWindow.closed) {
          releaseLease(renewed)
          return
        }
        globalInputLeaseRef.current = renewed
        renewTimer = setTimeout(renewLease, renewed.renewAfterMs)
      } catch {
        globalInputLeaseRef.current = null
        releaseLease(lease)
        setLeaseState("unavailable")
      }
    }

    void acquireLease()
    return () => {
      cancelled = true
      if (renewTimer) clearTimeout(renewTimer)
      const lease = globalInputLeaseRef.current
      globalInputLeaseRef.current = null
      releaseLease(lease)
    }
  }, [microphoneReserved, pipWindow, pushToTalkKey])

  const updateSelectedDiscussion = useCallback((id: string) => {
    selectedRef.current = id
    setSelectedDiscussionId(id)
    localStorage.setItem(SELECTED_DISCUSSION_KEY, id)
    notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)
  }, [])

  const closeSurface = useCallback(() => {
    const current = windowRef.current
    if (!current || current.closed) return
    stateRef.current = "closing"
    setSurfaceState("closing")
    current.close()
  }, [])

  const dockSurface = useCallback(() => {
    const id = selectedRef.current
    closeSurface()
    navigate(id ? `/apps/nova/chat/${id}` : "/apps/nova/chat")
  }, [closeSurface, navigate])

  const openSurface = useCallback((discussionId?: string, forCall = false): Promise<UiSurfaceActionResult> => {
    const existing = windowRef.current
    const alreadyOpen = Boolean(existing && !existing.closed)
    const alreadyOpening = Boolean(openingPromiseRef.current)
    const openingSelection = resolveFloatingOpenSelection({
      explicitDiscussionId: discussionId,
      openerPathname: window.location.pathname,
      persistedDiscussionId: selectedRef.current,
      surfaceAlreadyOpen: alreadyOpen,
      surfaceOpening: alreadyOpening,
    })
    if (!support.supported) {
      return Promise.resolve({
        ok: false,
        state: "unsupported",
        error: { code: support.reason ?? "unsupported", message: "Float Nova is available only in supported desktop browsers." },
      })
    }

    if (existing && !existing.closed) {
      existing.focus()
      return Promise.resolve({ ok: true, state: "open" })
    }
    if (openingPromiseRef.current) return openingPromiseRef.current

    if (!navigator.userActivation?.isActive) {
      return Promise.resolve({
        ok: false,
        state: stateRef.current,
        error: {
          code: "user_activation_required",
          message: "Opening Document Picture-in-Picture requires a trusted click or keyboard action.",
          selector: TRIGGER_SELECTOR,
          commandId: FLOATING_NOVA_COMMAND_ID,
          shortcut: FLOATING_NOVA_SHORTCUT,
        },
      })
    }

    const controller = (window as Window & FloatingNovaWindow).documentPictureInPicture!
    const requestedBounds = forCall ? { width: VOICE_FLOAT_WIDTH, height: Math.round(VOICE_FLOAT_WIDTH * 16 / 9) }
      : readFloatingWindowBounds(localStorage)
    stateRef.current = "opening"
    setSurfaceState("opening")
    notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)

    // This call must remain in the trusted activation task. Do not await setup first.
    const opening = controller.requestWindow({
      width: requestedBounds.width,
      height: requestedBounds.height,
    }).then((openedWindow) => {
      presentationCleanupRef.current?.()
      // RedLeaf scopes Nova's stylesheet to [data-plugin-css="nova"]; this window is
      // outside the shell's PluginCssBoundary, so both roots must carry the scope.
      const { root, portalContainer } = createFloatingNovaRoots<HTMLDivElement>(openedWindow.document, document.documentElement)
      presentationCleanupRef.current = copyDocumentPresentation(openedWindow.document, [root, portalContainer])

      const persistBounds = () => {
        if (!forCall) writeFloatingWindowBounds(localStorage, openedWindow)
      }
      const handleClosed = () => {
        getVoiceCallSurface()?.floatClosed()
        persistBounds()
        openedWindow.removeEventListener("resize", persistBounds)
        presentationCleanupRef.current?.()
        presentationCleanupRef.current = null
        windowRef.current = null
        stateRef.current = "closed"
        setPortalRoot(null)
        setOverlayRoot(null)
        setPipWindow(null)
        setSurfaceState("closed")
        notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)
      }
      openedWindow.addEventListener("resize", persistBounds)
      openedWindow.addEventListener("pagehide", handleClosed, { once: true })

      // Commit the one-time seed only after the browser has granted the window
      // and its document is ready. A denied/failed open must not silently alter
      // which discussion Float restores on a later successful attempt.
      if (openingSelection && openingSelection !== selectedRef.current)
        updateSelectedDiscussion(openingSelection)

      windowOpenedForVoice.current = forCall
      windowRef.current = openedWindow
      stateRef.current = "open"
      setPipWindow(openedWindow)
      setPortalRoot(root)
      setOverlayRoot(portalContainer)
      setSurfaceState("open")
      notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)
      if (!forCall) void api.post(`/api/ui/window-placements/${encodeURIComponent(FLOATING_NOVA_SURFACE_ID)}/attachments`, {
        windowTitle: document.title,
      }).catch(() => {})
      return { ok: true, state: "open" as const }
    }).catch((error: unknown) => {
      stateRef.current = "error"
      setSurfaceState("error")
      notifyUiSurfaceChanged(FLOATING_NOVA_SURFACE_ID)
      return {
        ok: false,
        state: "error" as const,
        error: {
          code: error instanceof DOMException ? error.name : "open_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }).finally(() => {
      if (openingPromiseRef.current === opening) openingPromiseRef.current = null
    })
    openingPromiseRef.current = opening
    return opening
  }, [support, updateSelectedDiscussion])

  useEffect(() => {
    const registration = {
      getSnapshot: (): UiSurfaceSnapshot => ({
        id: FLOATING_NOVA_SURFACE_ID,
        owner: "nova",
        name: "Float Nova",
        description: "Compact Nova chat or active Leaf Voice controls in a desktop always-on-top window.",
        kind: "document-picture-in-picture",
        supported: support.supported,
        unavailableReason: support.reason,
        state: stateRef.current,
        requiresUserActivation: true,
        commandId: FLOATING_NOVA_COMMAND_ID,
        shortcut: FLOATING_NOVA_SHORTCUT,
        selector: TRIGGER_SELECTOR,
        actions: ["open", "open-call", "focus", "close", "dock", "select-discussion", "capture-context", "show-discussions", "show-chat", "next-discussion", "previous-discussion", "new-discussion"],
        selectedResource: selectedRef.current ? { type: "discussion", id: selectedRef.current } : null,
        inputCapabilities: [{
          id: "push-to-talk",
          kind: "keyboard-hold",
          scope: "global",
          key: pushToTalkKey,
          state: globalInputStateRef.current,
          leaseEndpoint: GLOBAL_INPUT_LEASE_ENDPOINT,
          eventType: GLOBAL_INPUT_EVENT_TYPE,
        }],
      }),
      runAction: (action: string, args?: Readonly<Record<string, unknown>>): Promise<UiSurfaceActionResult> | UiSurfaceActionResult => {
        const discussionId = typeof args?.discussionId === "string" ? args.discussionId : undefined
        if (action === "open") return openSurface(discussionId)
        if (action === "open-call") {
          const voice = getVoiceCallSurface()
          const origin = voice?.getFloatOrigin()
          if (!voice || !origin)
            return { ok: false, state: stateRef.current, error: { code: "voice_call_required", message: "Start a voice call first." } }
          const alreadyOpen = !!windowRef.current && !windowRef.current.closed
          return openSurface(origin.discussionId, true).then(result => {
            if (result.ok && windowRef.current && !windowRef.current.closed && !voice.showInFloat(origin) && !alreadyOpen)
              closeSurface()
            return result
          })
        }
        if (action === "focus") {
          const current = windowRef.current
          if (!current || current.closed) return { ok: false, state: stateRef.current, error: { code: "surface_closed", message: "Float Nova is not open." } }
          current.focus()
          return { ok: true, state: "open" }
        }
        if (action === "close") {
          const current = windowRef.current
          closeSurface()
          return { ok: true, state: current && !current.closed ? "closing" : "closed" }
        }
        if (action === "dock") {
          const voice = getVoiceCallSurface()
          if (voice?.inFloat) {
            voice.openConversation()
            closeSurface()
          } else {
            dockSurface()
          }
          return { ok: true, state: "closing" }
        }
        if (action === "select-discussion" && discussionId) {
          updateSelectedDiscussion(discussionId)
          return { ok: true, state: stateRef.current }
        }
        if (action === "capture-context") {
          const current = windowRef.current
          if (!current || current.closed) {
            return { ok: false, state: stateRef.current, error: { code: "surface_closed", message: "Float Nova is not open." } }
          }
          if (!selectedRef.current) {
            return { ok: false, state: stateRef.current, error: { code: "discussion_required", message: "Select a writable discussion before attaching foreground context." } }
          }
          return new Promise<UiSurfaceActionResult>((resolve) => {
            let settled = false
            const finish = (result: UiSurfaceActionResult) => {
              if (settled) return
              settled = true
              clearTimeout(timeout)
              resolve(result)
            }
            const timeout = setTimeout(() => finish({
              ok: false,
              state: stateRef.current,
              error: { code: "capture_unavailable", message: "Float Nova did not accept the context capture request." },
            }), 30_000)
            const captureEvent = current.document.createEvent("CustomEvent")
            captureEvent.initCustomEvent(
              FLOATING_NOVA_CAPTURE_CONTEXT_EVENT,
              false,
              false,
              { respond: finish } satisfies FloatingNovaCaptureContextRequest,
            )
            current.document.dispatchEvent(captureEvent)
          })
        }
        if (["show-discussions", "show-chat", "next-discussion", "previous-discussion", "new-discussion"].includes(action)) {
          const current = windowRef.current
          if (!current || current.closed) return { ok: false, state: stateRef.current, error: { code: "surface_closed", message: "Float Nova is not open." } }
          const navigationEvent = current.document.createEvent("CustomEvent")
          navigationEvent.initCustomEvent(
            FLOATING_NOVA_NAVIGATION_EVENT,
            false,
            false,
            { action: action as FloatingNovaNavigationAction },
          )
          current.document.dispatchEvent(navigationEvent)
          return { ok: true, state: "open" }
        }
        return { ok: false, state: stateRef.current, error: { code: "unsupported_action", message: `Unsupported Float Nova action '${action}'.` } }
      },
    }
    return registerUiSurface(FLOATING_NOVA_SURFACE_ID, registration)
  }, [closeSurface, dockSurface, openSurface, pushToTalkKey, support, updateSelectedDiscussion])

  useEffect(() => () => {
    presentationCleanupRef.current?.()
    const current = windowRef.current
    if (current && !current.closed) current.close()
  }, [])

  const showCall = voiceSurface?.inFloat && !!voiceSurface.call.origin
  useEffect(() => {
    if (showCall && voiceSurface?.call.phase === "closing" && windowOpenedForVoice.current) closeSurface()
  }, [closeSurface, showCall, voiceSurface?.call.phase])

  if (!pipWindow || !portalRoot || !overlayRoot) return null

  return createPortal(
    <UiEnvironmentProvider document={pipWindow.document} portalContainer={overlayRoot}>
      {/* One host per document: the floating window has its own. It has no page to navigate. */}
      <ContextMenuHost pageActions={false} />
      {/* Likewise its own toast stack: useToast() in this window addresses this document. */}
      <Toaster />
      {/* Float keeps its own dock, off: its master-detail list and Artifacts surface must never register into the main window's dock. */}
      <DockHost layoutId="nova-float" enabled={false}>
        <div
          className="relative isolate h-full min-h-0 overflow-hidden bg-background text-foreground"
          data-slot="floating-nova-content"
        >
          <ShellLayerOutlet position="background" targetAppId="nova" />
          {showCall && voiceSurface ? (
            <FloatingVoiceCall call={voiceSurface.call}
              onOpenDiscussion={() => {
                const discussionId = voiceSurface.call.origin?.discussionId
                if (!discussionId) return
                window.focus()
                void navigate("/apps/nova/chat/" + encodeURIComponent(discussionId), { state: OPEN_CHAT_STATE })
              }} />
          ) : (
            <NovaRuntimeProvider>
              <FloatingNovaContent
                selectedDiscussionId={selectedDiscussionId}
                globalInputState={globalInputState}
                pushToTalkKey={pushToTalkKey}
                onSelectedDiscussionChange={updateSelectedDiscussion}
                onDock={dockSurface}
              />
            </NovaRuntimeProvider>
          )}
        </div>
      </DockHost>
    </UiEnvironmentProvider>,
    portalRoot,
  )
}

function FloatingVoiceCall({ call, onOpenDiscussion }: {
  call: NonNullable<ReturnType<typeof useVoiceCallSurface>>["call"]
  onOpenDiscussion: () => void
}) {
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const discussionId = call.origin?.discussionId ?? null
  const epoch = call.transcript.rows.findLast(row =>
    row.role === "activity" && row.activity?.records.some(record => !!record.epoch))
  const toolEpoch = epoch?.role === "activity" ? epoch.activity?.records.find(record => !!record.epoch)?.epoch : null
  const toolDetails = useDiscussionToolFields(discussionId, call.origin?.aiSessionId ?? null, toolEpoch ?? undefined)
  const payloadUrl = discussionId ? "/api/apps/nova/discussions/" + encodeURIComponent(discussionId) + "/messages/" : null
  const loadTranscriptPayload = useCallback<TranscriptPayloadLoader>((ref, range, signal) => {
    if (!payloadUrl) return Promise.reject(new Error("This call has no discussion"))
    return fetchTranscriptPayload(payloadUrl + ref.recordId + "/output", ref, range, signal)
  }, [payloadUrl])
  const getTranscriptPayloadDownloadUrl = useCallback((ref: TranscriptPayloadRef) =>
    payloadUrl ? payloadUrl + ref.recordId + "/output?download=true" : "#", [payloadUrl])

  return (
    <section className="nova-float-voice" data-slot="floating-voice-call" aria-label="Leaf Voice in Float">
      <VoiceSessionPanel {...voiceSessionPanelProps(call)} floating returnFocusRef={returnFocusRef}
        onOpenDiscussion={onOpenDiscussion} toolDetails={toolDetails}
        loadTranscriptPayload={loadTranscriptPayload} getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl} />
    </section>
  )
}