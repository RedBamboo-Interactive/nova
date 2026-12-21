export interface ClientNavigator {
  readonly userAgent: string
  readonly userAgentData?: { readonly mobile?: boolean }
}

/** A phone or tablet browser: client hints first, else the user agent. */
export function isMobileClient(
  targetNavigator: ClientNavigator | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator as Navigator & ClientNavigator,
): boolean {
  return targetNavigator?.userAgentData?.mobile === true
    || /Android|iPhone|iPad|iPod|Mobile/i.test(targetNavigator?.userAgent ?? "")
}
