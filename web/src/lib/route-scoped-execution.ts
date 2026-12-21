import type { ExecutionTokenClient } from "@redbamboo/utility"

export const NOVA_ROUTE = "/apps/nova"

export function isNovaRoute(pathname: string): boolean {
  return pathname === NOVA_ROUTE || pathname.startsWith(`${NOVA_ROUTE}/`)
}

/**
 * RedLeaf records in each browser app token the page it was minted on. Nova's shell services
 * (Home, Float, anchored panes, Voice) may mint from any page, and then the token names that
 * page as a shell-service step; Nova's owner reads (delegation activity, confidential
 * discussions) accept only a token minted on Nova's own route. One cached token carried
 * whichever page minted it first into the other: a tab opened on Home kept its shell token
 * after moving to Nova, and every delegations read answered nothing until it expired.
 *
 * So Nova's route and the pages outside it each keep their own token. The page in view
 * when a request starts picks one; the mint it may trigger starts in the same tick, so
 * the Referer RedLeaf reads is that same page.
 */
export function createRouteScopedExecutionClient(
  appId: string,
  createClient: (appId: string) => ExecutionTokenClient,
  pathname: () => string,
): ExecutionTokenClient {
  const route = createClient(appId)
  const shell = createClient(appId)
  const current = () => isNovaRoute(pathname()) ? route : shell
  return {
    appId,
    fetch: (path, init) => current().fetch(path, init),
    inspect: () => current().inspect(),
    invalidate: () => {
      route.invalidate()
      shell.invalidate()
    },
  }
}
