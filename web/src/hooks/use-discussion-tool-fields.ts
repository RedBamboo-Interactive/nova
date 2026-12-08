import { useCallback, useLayoutEffect, useRef } from "react"
import { fetchToolField, type ToolDetailProps, type ToolFieldLoader, type ToolFieldRef } from "@redbamboo/chat"

/** Scope the shared viewer to the currently rendered, authorized discussion view. */
export function useDiscussionToolFields(
  discussionId: string | null,
  sessionId: string | null,
  epoch: string | undefined,
): ToolDetailProps {
  const scope = useRef<{ key: string; controller: AbortController } | null>(null)
  const key = discussionId && sessionId && epoch ? JSON.stringify([discussionId, sessionId, epoch]) : undefined
  useLayoutEffect(() => {
    if (!key) return
    const controller = new AbortController()
    scope.current = { key, controller }
    return () => {
      scope.current = null
      controller.abort()
    }
  }, [key])

  const fieldPath = useCallback((ref: ToolFieldRef) => {
    if (!discussionId || !epoch || !key || scope.current?.key !== key
      || ref.state !== "available" || !Number.isSafeInteger(ref.recordId) || ref.recordId < 1
      || (ref.field !== "arguments" && ref.field !== "result")) return undefined
    return `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/messages/${ref.recordId}/${ref.field}?epoch=${encodeURIComponent(epoch)}`
  }, [discussionId, epoch, key])

  const loadToolField = useCallback<ToolFieldLoader>(async (ref, range, signal) => {
    const path = fieldPath(ref)
    const currentScope = scope.current
    if (!path || !currentScope) throw new DOMException("Tool detail view changed", "AbortError")
    const requestSignal = AbortSignal.any([signal, currentScope.controller.signal])
    requestSignal.throwIfAborted()
    const result = await fetchToolField(path, ref, range, requestSignal)
    requestSignal.throwIfAborted()
    return result
  }, [fieldPath])

  const getToolFieldDownloadUrl = useCallback((ref: ToolFieldRef) => {
    const path = fieldPath(ref)
    return path && `${path}&download=true`
  }, [fieldPath])

  return key ? { loadToolField, getToolFieldDownloadUrl, toolDetailScopeKey: key } : {}
}
