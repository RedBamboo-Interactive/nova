/**
 * Just enough DOM for react-dom/client to mount and update plain elements under `node --test`,
 * so a test can count renders. Not a general DOM: no layout, no events beyond registration.
 */
class FakeNode {
  nodeType = 1
  nodeName = "DIV"
  tagName = "DIV"
  namespaceURI = "http://www.w3.org/1999/xhtml"
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  attributes = new Map<string, string>()
  style = new Proxy({} as Record<string, unknown>, { get: (target, key) => key === "setProperty" || key === "removeProperty" ? () => {} : target[key as string], set: (target, key, value) => { target[key as string] = value; return true } })
  ownerDocument: unknown
  private nodeText = ""
  constructor(ownerDocument: unknown, type = 1, name = "DIV") {
    this.ownerDocument = ownerDocument
    this.nodeType = type
    this.nodeName = name
    this.tagName = name
  }
  get firstChild() { return this.childNodes[0] ?? null }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
  get nextSibling(): FakeNode | null { const siblings = this.parentNode?.childNodes; return siblings ? siblings[siblings.indexOf(this) + 1] ?? null : null }
  get nodeValue() { return this.nodeText }
  set nodeValue(value: string) { this.nodeText = value }
  get textContent() { return this.nodeType === 3 ? this.nodeText : this.childNodes.map(child => child.textContent).join("") }
  set textContent(value: string) {
    this.childNodes.forEach(child => { child.parentNode = null })
    this.childNodes = value ? [Object.assign(new FakeNode(this.ownerDocument, 3, "#text"), { nodeValue: value, parentNode: this })] : []
  }
  appendChild(child: FakeNode) { return this.insertBefore(child, null) }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child)
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index === -1) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    child.parentNode = this
    return child
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1)
    child.parentNode = null
    return child
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  removeAttribute(name: string) { this.attributes.delete(name) }
  hasAttribute(name: string) { return this.attributes.has(name) }
  addEventListener() {}
  removeEventListener() {}
  contains(node: FakeNode | null): boolean { return node === this || this.childNodes.some(child => child.contains(node)) }
}

export function installFakeDom() {
  const document = new FakeNode(null, 9, "#document") as FakeNode & Record<string, unknown>
  document.ownerDocument = document
  Object.assign(document, {
    createElement: (name: string) => new FakeNode(document, 1, name.toUpperCase()),
    createElementNS: (_ns: string, name: string) => new FakeNode(document, 1, name),
    createTextNode: (text: string) => Object.assign(new FakeNode(document, 3, "#text"), { nodeValue: text }),
    createComment: (text: string) => Object.assign(new FakeNode(document, 8, "#comment"), { nodeValue: text }),
    defaultView: null,
    documentElement: new FakeNode(document, 1, "HTML"),
    activeElement: null,
  })
  const window = { document, navigator: { userAgent: "node" }, addEventListener() {}, removeEventListener() {}, location: { href: "http://localhost/" }, setTimeout, clearTimeout, HTMLIFrameElement: class {} }
  document.defaultView = window
  Object.assign(globalThis, { window, document })
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true })
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false
  return { document, container: new FakeNode(document, 1, "DIV") as unknown as Element }
}
