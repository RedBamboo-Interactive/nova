import { useState } from "react"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@redbamboo/ui"
import { destinationId, groupDestinations, type VoiceDestination } from "../lib/voice-rooms"

export function ServerIcon({ room }: { room: VoiceDestination }) {
  const [failed, setFailed] = useState<string>()
  const url = room.iconUrl
  const isPluginIcon = url && /^\/plugin-static\/[a-z0-9-]+\/[\w-]+\.png$/.test(url)
  if (url && url !== failed && (isPluginIcon || /^https:\/\/cdn\.discordapp\.com\/icons\//.test(url) || /^\/api\/assets\/[\w.-]+$/.test(url)))
    return <img className={"size-5 shrink-0 " + (isPluginIcon && room.transportId === "visio"
      ? "object-contain p-0.5 brightness-0 invert-[0.36] dark:invert-[0.67]"
      : "rounded-full object-cover")}
      src={url} alt="" onError={() => setFailed(url)} />
  return <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-background text-[9px] font-medium" aria-hidden>
    {room.server.trim().split(/\s+/).slice(0, 3).map(word => Array.from(word)[0]).join("").toUpperCase()}
  </span>
}

export function VoiceDestinationPicker({ rooms, selected, onChange }: {
  rooms: VoiceDestination[]
  selected: VoiceDestination | null
  onChange: (room: VoiceDestination | null) => void
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger className="nova-voice-stage__status max-w-full min-h-7 cursor-pointer gap-1.5 text-start"
        aria-label="Call destination">
        {selected ? <ServerIcon room={selected} /> : <i className="ph ph-headphones" aria-hidden />}
        <span className="line-clamp-2 wrap-anywhere">{selected ? selected.server + " / " + selected.channel : "This device"}</span>
        <i className="ph-bold ph-caret-down text-xs" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="min-w-52 max-w-64 max-h-80 overflow-y-auto">
        <DropdownMenuRadioGroup value={selected ? destinationId(selected) : "local"} onValueChange={id => {
          if (id === "local") onChange(null)
          else {
            const next = rooms.find(room => destinationId(room) === id)
            if (next && !next.unavailable) onChange(next)
          }
        }}>
          <DropdownMenuRadioItem value="local" closeOnClick aria-label="This device">
            <i className="ph ph-headphones" aria-hidden />This device
          </DropdownMenuRadioItem>
          {groupDestinations(rooms).map(([key, group]) => (
            <DropdownMenuGroup key={key}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="flex items-center gap-2">
                <ServerIcon room={group[0]} /><span className="truncate">{group[0].server}</span>
              </DropdownMenuLabel>
              {group.map(room => <DropdownMenuRadioItem key={destinationId(room)}
                value={destinationId(room)} closeOnClick disabled={!!room.unavailable}
                aria-label={room.server + " / " + room.channel}>
                <i className="ph-fill ph-speaker-high" aria-hidden />
                <span className="min-w-0 wrap-anywhere">{room.channel}
                  {room.unavailable && <span className="block text-xs text-muted-foreground">{room.unavailable}</span>}
                </span>
              </DropdownMenuRadioItem>)}
            </DropdownMenuGroup>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
