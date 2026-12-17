import { createContext, useContext, useEffect, useState, type ReactNode } from "react"

const DiscussionDisplayDay = createContext<Date | undefined>(undefined)

export function DiscussionDisplayDayProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    function update() {
      clearTimeout(timer)
      const current = new Date()
      const midnight = new Date(current)
      midnight.setHours(24, 0, 0, 0)
      setNow(current)
      timer = setTimeout(update, midnight.getTime() - current.getTime())
    }
    update()
    window.addEventListener("focus", update)
    document.addEventListener("visibilitychange", update)
    return () => {
      clearTimeout(timer)
      window.removeEventListener("focus", update)
      document.removeEventListener("visibilitychange", update)
    }
  }, [])

  return <DiscussionDisplayDay.Provider value={now}>{children}</DiscussionDisplayDay.Provider>
}

export function useDiscussionDisplayDay() {
  return useContext(DiscussionDisplayDay)
}
