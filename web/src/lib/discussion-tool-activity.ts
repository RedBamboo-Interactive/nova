import type { PersistedMessage, ToolActivity, ToolFieldRef } from "@redbamboo/chat"

type ToolFields = {
  toolInputRef?: ToolFieldRef | null
  toolResultRef?: ToolFieldRef | null
  toolActivity?: (ToolActivity & { name?: string; skillId?: string; taskId?: string }) | null
}

function fieldRef(ref: ToolFieldRef | null | undefined, field: ToolFieldRef["field"], recordId?: number | string) {
  if (!ref || ref.field !== field || !Number.isSafeInteger(ref.recordId) || ref.recordId < 1
    || (recordId != null && ref.recordId !== Number(recordId))
    || !["available", "expired", "pending", "unknown"].includes(ref.state)) return undefined
  const { length, state } = ref
  return { recordId: ref.recordId, field, state, ...(Number.isSafeInteger(length) && length! >= 0 ? { length } : {}) }
}

/** Preserve Compute's typed facts and expose the names consumed by the shared Chat viewer. */
export function projectToolActivity(fields: ToolFields, recordId?: number | string) {
  const activity = fields.toolActivity
  return {
    toolInputRef: fieldRef(fields.toolInputRef, "arguments", recordId),
    toolResultRef: fieldRef(fields.toolResultRef, "result", recordId),
    toolActivity: activity && {
      ...activity,
      effectiveName: activity.effectiveName ?? activity.name,
      skillName: activity.skillName ?? activity.skillId,
    },
  }
}

export function projectCompactRecord(record: PersistedMessage, questionCalls: ReadonlySet<string>) {
  const fields = projectToolActivity(record, record.id)
  const payload = record.payloadRef
  const association = record.toolUseId ?? record.messageId
  const isQuestion = record.toolName === "AskUserQuestion" || (!!association && questionCalls.has(association))
  if (record.eventType !== "tool_result" || isQuestion || payload?.kind !== "tool-output"
    || !Number.isSafeInteger(payload.recordId) || payload.recordId !== Number(record.id))
    return { ...record, ...fields }

  const result: ToolFieldRef = {
    recordId: payload.recordId,
    field: "result",
    state: payload.available ? "available" : "expired",
    length: payload.length,
  }
  return { ...record, ...fields, toolResultRef: fields.toolResultRef ?? result, payloadRef: null }
}
