/**
 * RedLeaf isolates federated plugin CSS inside `@scope ([data-plugin-css="<id>"])`
 * (redleaf web/src/plugin-css.tsx). Nova content the shell does not wrap itself (the
 * header call bar, Home) carries the same marker so Nova's scoped rules apply there.
 */
export const NOVA_PLUGIN_CSS_SCOPE = "nova"
