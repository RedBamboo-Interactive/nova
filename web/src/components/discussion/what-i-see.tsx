import { useCallback, useEffect, useRef, useState } from "react"
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger, useToast, useUiEnvironment } from "@redbamboo/ui"
import type { UploadedAttachment } from "@redbamboo/chat"
import { captureVisibleAppContext, VisibleAppContextCaptureError, type UiSurfaceActionResult, type VisibleAppContext } from "@redbamboo/utility"
import { translateUi } from "../../localization"
import { useNovaPendingContext } from "../../App"
import { attachmentTransport } from "../../panels/DiscussionPane"
import { captureMonitorVisualSource, listMonitorVisualSources, monitorCaptureToContext, type MonitorVisualSource } from "../../lib/visual-capture"
import { isMobileClient } from "../../lib/mobile-client"
import { redLeafPageSource } from "../../lib/what-i-see-source"
import type { DiscussionInfo } from "../../lib/types"

/** A discussion that cannot take a context attachment: a Heartbeat, another app's, or closed. */
function readOnly(discussion: DiscussionInfo) {
  return discussion.type === "heartbeat" || !!discussion.ownedBy || discussion.status === "archived" || discussion.status === "archiving"
}

/**
 * The composer's "What I see" action for one discussion: capture the RedLeaf page or a physical monitor and
 * attach it to that discussion's next message. The centre uses it for its discussion and an anchored pane for
 * its own, so a capture from a pane lands in the pane's composer. From a pane in the dock overlay, the RedLeaf
 * page is still the one behind the overlay (see redLeafPageSource).
 */
export function useWhatISee(discussion: DiscussionInfo | null | undefined) {
  const { toast } = useToast()
  const environment = useUiEnvironment()
  const pendingContext = useNovaPendingContext()
  const mobileClient = isMobileClient(environment.window.navigator)
  const [capturingContext, setCapturingContext] = useState(false)
  const capturingContextRef = useRef(false)
  const [contextPickerOpen, setContextPickerOpen] = useState(false)
  const [redLeafPreview, setRedLeafPreview] = useState<VisibleAppContext | null>(null)
  const [monitorSources, setMonitorSources] = useState<MonitorVisualSource[]>([])
  const [monitorSourcesLoading, setMonitorSourcesLoading] = useState(false)
  const [monitorSourcesError, setMonitorSourcesError] = useState<string | null>(null)

  const attachVisibleContext = useCallback(async (
    discussionId: string,
    initialContext: VisibleAppContext,
    filename: string,
    screenshotAlreadyUnavailable = false,
  ) => {
    let context = initialContext
    let screenshotAttachment: UploadedAttachment | undefined
    let degraded = screenshotAlreadyUnavailable

    if (context.screenshot) {
      try {
        const blob = await fetch(`data:${context.screenshot.mediaType};base64,${context.screenshot.base64}`).then(response => response.blob())
        screenshotAttachment = await attachmentTransport.upload(new File([blob], filename, { type: context.screenshot.mediaType }))
      } catch {
        context = { ...context, screenshot: undefined }
        degraded = true
      }
    }

    pendingContext.set(discussionId, {
      context,
      screenshotAttachment,
      discard: screenshotAttachment
        ? () => { void attachmentTransport.delete(screenshotAttachment.id).catch(() => {}) }
        : undefined,
    })

    if (degraded) {
      toast({
        title: translateUi("contextAttachedWithoutScreenshot"),
        description: translateUi("theSourceDetailsAndMetadataAreReady"),
        variant: "default",
      })
    }
  }, [pendingContext, toast])

  const capture = useCallback(async (): Promise<UiSurfaceActionResult> => {
    if (!discussion) {
      return { ok: false, state: "open", error: { code: "discussion_required", message: "Select a discussion before attaching foreground context." } }
    }
    if (readOnly(discussion)) {
      return { ok: false, state: "open", error: { code: "discussion_read_only", message: "This discussion cannot accept a context attachment." } }
    }
    if (capturingContextRef.current) {
      return { ok: false, state: "open", error: { code: "capture_in_progress", message: "Foreground context is already being captured." } }
    }

    capturingContextRef.current = true
    setCapturingContext(true)
    try {
      const captured = await captureVisibleAppContext(redLeafPageSource(window, environment.window))
      await attachVisibleContext(discussion.id, captured.context, "what-i-see-redleaf.png", captured.screenshotStatus === "unavailable")
      setContextPickerOpen(false)
      return { ok: true, state: "open" }
    } catch (error) {
      const sourceChanged = error instanceof VisibleAppContextCaptureError && error.code === "source_changed"
      const message = sourceChanged
        ? "The foreground app changed during capture. Try once more on the page you want to share."
        : error instanceof Error ? error.message : "Foreground context could not be captured."
      toast({ title: sourceChanged ? "Screen changed" : "Context capture failed", description: message, variant: "error" })
      return {
        ok: false,
        state: "open",
        error: { code: sourceChanged ? "source_changed" : "capture_failed", message },
      }
    } finally {
      capturingContextRef.current = false
      setCapturingContext(false)
    }
  }, [attachVisibleContext, discussion, environment.window, toast])

  const captureMonitor = useCallback(async (sourceId: string): Promise<void> => {
    if (!discussion || capturingContextRef.current || readOnly(discussion)) return

    capturingContextRef.current = true
    setCapturingContext(true)
    try {
      setContextPickerOpen(false)
      await new Promise<void>(resolve => {
        environment.window.requestAnimationFrame(() => environment.window.requestAnimationFrame(() => resolve()))
      })
      const captured = await captureMonitorVisualSource(sourceId)
      await attachVisibleContext(discussion.id, monitorCaptureToContext(captured), `what-i-see-${captured.name.toLowerCase().replace(/\s+/g, "-")}.png`)
    } catch (error) {
      toast({
        title: translateUi("monitorCaptureFailed"),
        description: error instanceof Error ? error.message : "The selected monitor could not be captured.",
        variant: "error",
      })
    } finally {
      capturingContextRef.current = false
      setCapturingContext(false)
    }
  }, [attachVisibleContext, discussion, environment.window, toast])

  const refreshContextSources = useCallback(() => {
    const controller = new AbortController()
    setRedLeafPreview(null)
    setMonitorSources([])
    setMonitorSourcesLoading(true)
    setMonitorSourcesError(null)
    void Promise.allSettled([
      captureVisibleAppContext(redLeafPageSource(window, environment.window))
        .then(captured => setRedLeafPreview(captured.context)),
      listMonitorVisualSources(controller.signal)
        .then(setMonitorSources)
        .catch(error => {
          setMonitorSources([])
          setMonitorSourcesError(error instanceof Error ? error.message : "Physical monitors are unavailable.")
        }),
    ]).finally(() => setMonitorSourcesLoading(false))
    return () => controller.abort()
  }, [environment.window])

  useEffect(() => {
    if (!contextPickerOpen) return
    return refreshContextSources()
  }, [contextPickerOpen, refreshContextSources])

  const renderAction = useCallback(({ disabled }: { disabled: boolean }) => {
    if (mobileClient) {
      return (
        <button
          type="button"
          onClick={() => { void capture() }}
          disabled={disabled || capturingContext}
          className="w-7 h-7 flex items-center justify-center rounded text-muted-a50 hover:text-text-muted hover:bg-overlay-6 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title={translateUi("attachWhatISee")}
          aria-label={translateUi("attachWhatISee")}
          data-slot="what-i-see-trigger"
          data-mobile-direct-capture="true"
        >
          <i className={`ph-bold ${capturingContext ? "ph-spinner animate-spin" : "ph-eye"} text-xs`} aria-hidden="true" />
        </button>
      )
    }

    return (
      <Popover open={contextPickerOpen} onOpenChange={setContextPickerOpen}>
        <PopoverTrigger
          disabled={disabled || capturingContext}
          className="w-7 h-7 flex items-center justify-center rounded text-muted-a50 hover:text-text-muted hover:bg-overlay-6 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title={translateUi("attachWhatISee")}
          aria-label={translateUi("attachWhatISee")}
          data-slot="what-i-see-trigger"
        >
          <i className={`ph-bold ${capturingContext ? "ph-spinner animate-spin" : "ph-eye"} text-xs`} aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          className="w-[min(22rem,calc(100vw-1rem))] gap-2 p-3"
          data-slot="what-i-see-source-picker"
        >
          <PopoverHeader>
            <PopoverTitle>{translateUi("shareWhatISee")}</PopoverTitle>
            <p className="text-[11px] leading-snug text-text-muted">{translateUi("chooseExactlyWhatNovaCanSeeIn")}</p>
          </PopoverHeader>

          <div className="grid max-h-[22rem] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
            <button
              type="button"
              onClick={() => { void capture() }}
              disabled={capturingContext}
              className="group overflow-hidden rounded-lg border border-overlay-10 bg-overlay-4 text-left transition-colors hover:border-accent-a40 hover:bg-overlay-6 disabled:opacity-50"
              data-slot="what-i-see-source-option"
              data-source-kind="redleaf"
            >
              <div className="aspect-video overflow-hidden bg-overlay-8">
                {redLeafPreview?.screenshot ? (
                  <img
                    src={`data:${redLeafPreview.screenshot.mediaType};base64,${redLeafPreview.screenshot.base64}`}
                    alt={translateUi("currentRedleafView")}
                    className="h-full w-full object-cover object-top"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center"><i className="ph-bold ph-leaf text-lg text-accent" aria-hidden="true" /></div>
                )}
              </div>
              <div className="px-2 py-1.5">
                <div className="truncate text-xs font-medium text-text-secondary">RedLeaf</div>
                <div className="truncate text-[10px] text-text-muted">{translateUi("currentPageOnly")}</div>
              </div>
            </button>

            {monitorSources.map(source => (
              <button
                key={source.id}
                type="button"
                onClick={() => { void captureMonitor(source.id) }}
                disabled={capturingContext}
                className="group overflow-hidden rounded-lg border border-overlay-10 bg-overlay-4 text-left transition-colors hover:border-accent-a40 hover:bg-overlay-6 disabled:opacity-50"
                data-slot="what-i-see-source-option"
                data-source-kind="monitor"
                data-source-id={source.id}
              >
                <div className="relative aspect-video overflow-hidden bg-overlay-8">
                  <img
                    src={`data:${source.previewMediaType};base64,${source.previewBase64}`}
                    alt={translateUi("previewOf", { v0: source.name })}
                    className="h-full w-full object-cover"
                  />
                  {source.primary && <span className="absolute right-1 top-1 rounded bg-background/80 px-1 py-0.5 text-[8px] font-medium text-text-secondary">{translateUi("primary")}</span>}
                </div>
                <div className="px-2 py-1.5">
                  <div className="truncate text-xs font-medium text-text-secondary">{source.name}</div>
                  <div className="truncate text-[10px] text-text-muted">
                    {source.bounds.width}×{source.bounds.height}
                    {source.applications.length > 0 ? ` · ${source.applications.join(", ")}` : ""}
                  </div>
                </div>
              </button>
            ))}

            {monitorSourcesLoading && monitorSources.length === 0 && (
              <div className="flex aspect-video items-center justify-center rounded-lg border border-overlay-10 bg-overlay-4 text-[10px] text-text-muted" data-slot="what-i-see-sources-loading">
                <i className="ph-bold ph-spinner mr-1.5 animate-spin" aria-hidden="true" /> {translateUi("loadingMonitors")}
              </div>
            )}
          </div>

          {monitorSourcesError && (
            <p className="text-[10px] leading-snug text-text-muted" data-slot="what-i-see-monitors-unavailable">
              {translateUi("physicalMonitorsAreAvailableOnlyInThe")}
            </p>
          )}
        </PopoverContent>
      </Popover>
    )
  }, [capture, captureMonitor, capturingContext, contextPickerOpen, mobileClient, monitorSources, monitorSourcesError, monitorSourcesLoading, redLeafPreview])

  return { capture, renderAction }
}
