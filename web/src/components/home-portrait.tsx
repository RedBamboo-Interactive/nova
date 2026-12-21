import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { decodeImage, isImageDecoded, portraitEntrance } from "../lib/image-decode"
import { isLeafBootPending } from "../lib/leaf-boot-hold"

const FADE_MS = 360

interface Layer { key: number; src: string; fade: boolean }

function prefersReducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function PortraitLayer({ src, fade, className, style, onShown }: {
  src: string
  fade: boolean
  className?: string
  style?: CSSProperties
  onShown: () => void
}) {
  const image = useRef<HTMLImageElement>(null)
  const shown = useRef(onShown)
  shown.current = onShown
  // Before paint, so a fading portrait never flashes at full opacity first.
  useLayoutEffect(() => {
    const element = image.current
    if (!fade || !element || typeof element.animate !== "function") {
      shown.current()
      return
    }
    const animation = element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease-out", fill: "backwards" })
    let done = false
    const finish = () => {
      if (done) return
      done = true
      shown.current()
    }
    animation.finished.then(finish, () => {})
    // A backgrounded tab can hold the animation; never keep the old layer around for it.
    const guard = window.setTimeout(finish, FADE_MS + 400)
    return () => {
      done = true
      window.clearTimeout(guard)
      animation.cancel()
    }
  }, [fade])
  return <img ref={image} className={className} style={style} alt="" src={src} decoding="async" draggable={false} />
}

/**
 * Home's portrait. It appears only once decoded: at once when that happens behind the boot curtain or
 * the image was already decoded, otherwise with a short fade. A new avatar crossfades over the old one.
 */
export function HomePortrait({ src, className, style }: { src: string; className?: string; style?: CSSProperties }) {
  const next = useRef(1)
  const [layers, setLayers] = useState<Layer[]>(() => isImageDecoded(src) ? [{ key: 0, src, fade: false }] : [])
  const layersRef = useRef(layers)
  layersRef.current = layers

  useEffect(() => {
    const top = layersRef.current.at(-1)
    if (top?.src === src) return
    const alreadyDecoded = isImageDecoded(src)
    let live = true
    void decodeImage(src).then(ok => {
      if (!live) return
      // A failed new avatar keeps the portrait already on screen; with none, nothing is shown.
      if (!ok) return
      const fade = portraitEntrance({
        reducedMotion: prefersReducedMotion(),
        bootPending: isLeafBootPending(),
        replacing: layersRef.current.length > 0,
        alreadyDecoded,
      }) === "fade"
      const layer = { key: next.current++, src, fade }
      setLayers(previous => fade ? [...previous.slice(-1), layer] : [layer])
    })
    return () => { live = false }
  }, [src])

  return <>
    {layers.map(layer => (
      <PortraitLayer key={layer.key} src={layer.src} fade={layer.fade} className={className} style={style}
        onShown={() => setLayers(previous => {
          const index = previous.findIndex(item => item.key === layer.key)
          return index > 0 ? previous.slice(index) : previous
        })} />
    ))}
  </>
}
