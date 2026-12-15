import { useState } from "react"
import { Input, Popover, PopoverContent, PopoverTrigger } from "@redbamboo/ui"
import { destinationId, groupDestinations, roomAddressDestination, type VoiceDestination,
  type VoiceRoomAddressInput } from "../lib/voice-rooms"

export function ServerIcon({ room }: { room: Pick<VoiceDestination, "transportId" | "server" | "iconUrl"> }) {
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

function RoomOption({ active, disabled, label, icon, onSelect }: {
  active: boolean
  disabled?: boolean
  label: string
  icon: string
  onSelect: () => void
}) {
  return <button type="button" disabled={disabled} aria-pressed={active} onClick={onSelect}
    className={"relative flex w-full items-center gap-2 rounded-md py-1.5 ps-2 pe-8 text-start text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
      + (active ? " bg-primary/15" : "")}>
    <i className={"ph " + icon} aria-hidden />
    <span className="min-w-0 wrap-anywhere">{label}</span>
    {active && <i className="ph-bold ph-check absolute end-2 text-primary" aria-hidden />}
  </button>
}

export function VoiceDestinationPicker({ rooms, addresses, selected, onChange }: {
  rooms: VoiceDestination[]
  addresses: VoiceRoomAddressInput[]
  selected: VoiceDestination | null
  onChange: (room: VoiceDestination | null) => void
}) {
  const [open, setOpen] = useState(false)
  const select = (room: VoiceDestination | null) => {
    onChange(room)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger className="nova-voice-stage__status max-w-full min-h-7 cursor-pointer gap-1.5 text-start"
        aria-label="Call destination">
        {selected ? <ServerIcon room={selected} /> : <i className="ph ph-headphones" aria-hidden />}
        <span className="line-clamp-2 wrap-anywhere">{selected ? selected.server + " / " + selected.channel : "This device"}</span>
        <i className="ph-bold ph-caret-down text-xs" aria-hidden />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} aria-label="Voice destinations"
        className="max-h-80 w-64 max-w-[calc(100vw-1rem)] gap-0 overflow-y-auto border border-border p-1">
        <RoomOption active={!selected} label="This device" icon="ph-headphones" onSelect={() => select(null)} />
        {groupDestinations(rooms).map(([key, group]) => (
          <section key={key} className="mt-1 border-t border-border pt-1" aria-label={group[0].server}>
            <div className="flex items-center gap-2 px-2 py-1.5 text-xs font-medium text-muted-foreground">
              <ServerIcon room={group[0]} /><span className="truncate">{group[0].server}</span>
            </div>
            {group.map(room => (
              <div key={destinationId(room)}>
                <RoomOption active={!!selected && !selected.isAddress && destinationId(room) === destinationId(selected)}
                  disabled={!!room.unavailable} label={room.channel} icon="ph-fill ph-speaker-high" onSelect={() => select(room)} />
                {room.unavailable && <p className="px-2 pb-1 text-xs text-muted-foreground">{room.unavailable}</p>}
              </div>
            ))}
          </section>
        ))}
        {addresses.map(input => {
          const active = selected?.isAddress && selected.transportId === input.transportId
          return <section key={input.transportId} className="mt-1 border-t border-border px-2 py-2" aria-label={input.server}>
            <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <ServerIcon room={input} /><span className="truncate">{input.server}</span>
              {active && <i className="ph-bold ph-check ms-auto text-primary" aria-hidden />}
            </div>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {input.label}
              <Input autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={512}
                value={active ? selected.id : ""}
                onChange={event => onChange(roomAddressDestination(input, event.currentTarget.value))}
                onKeyDown={event => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    setOpen(false)
                  }
                }}
              />
            </label>
          </section>
        })}
      </PopoverContent>
    </Popover>
  )
}
