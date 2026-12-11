import { useEffect, useRef } from "react"
import type { VoiceVisualSurface } from "../lib/voice-visuals"

export function VoiceVisualImage({ fallback, surface, className }: {
  fallback: string
  surface?: VoiceVisualSurface
  className?: string
}) {
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => surface?.subscribe(frame => {
    if (image.current) image.current.src = frame ?? fallback
  }), [fallback, surface])
  return <img ref={image} src={fallback} className={className} alt="" />
}