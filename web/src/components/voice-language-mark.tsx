/** Decorative locale marks. Labels remain language names in the field and menu. */
export function VoiceLanguageMark({ language }: { language?: string | null }) {
  if (!language) return <i className="ph ph-translate text-muted-foreground" aria-hidden="true" />
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 24 16" className="nova-voice-settings__flag">
      {language === "en" && <>
        <path fill="#234178" d="M0 0h24v16H0z" />
        <path stroke="#fff" strokeWidth="3" d="m0 0 24 16m0-16L0 16" />
        <path stroke="#c8102e" strokeWidth="1.2" d="m0 0 24 16m0-16L0 16" />
        <path stroke="#fff" strokeWidth="5" d="M12 0v16M0 8h24" />
        <path stroke="#c8102e" strokeWidth="3" d="M12 0v16M0 8h24" />
      </>}
      {language === "fr" && <>
        <path fill="#183c80" d="M0 0h8v16H0z" /><path fill="#fff" d="M8 0h8v16H8z" />
        <path fill="#e53c42" d="M16 0h8v16h-8z" />
      </>}
      {language === "de" && <>
        <path fill="#161616" d="M0 0h24v16H0z" />
        <path fill="#d1141d" d="M0 5.33h24v10.67H0z" />
        <path fill="#ffce31" d="M0 10.67h24V16H0z" />
      </>}
      {language === "es" && <>
        <path fill="#b51d31" d="M0 0h24v16H0z" />
        <path fill="#f4c541" d="M0 4h24v8H0z" />
      </>}
      {language === "it" && <>
        <path fill="#008c52" d="M0 0h8v16H0z" />
        <path fill="#fff" d="M8 0h8v16H8z" />
        <path fill="#d52b3b" d="M16 0h8v16h-8z" />
      </>}
      {language === "ja" && <>
        <path fill="#fff" d="M0 0h24v16H0z" /><circle cx="12" cy="8" r="4.7" fill="#bc002d" />
      </>}
      {language === "zh" && <>
        <path fill="#de2910" d="M0 0h24v16H0z" />
        <path fill="#ffde00" d="m4.2 2 .7 2h2.1L5.3 5.3l.7 2-1.8-1.2-1.8 1.2.7-2L1.4 4h2.1z" />
        <path stroke="#ffde00" strokeWidth="1.25" strokeLinecap="round" d="M8.2 2h.1m1 2h.1m0 2h.1m-1.3 1.8h.1" />
      </>}
      {language === "ko" && <>
        <path fill="#fff" d="M0 0h24v16H0z" />
        <g transform="rotate(33 12 8)">
          <path fill="#cd2e3a" d="M8.3 8a3.7 3.7 0 1 1 7.4 0z" />
          <path fill="#0047a0" d="M8.3 8a1.85 1.85 0 0 1 3.7 0 1.85 1.85 0 0 0 3.7 0 3.7 3.7 0 0 1-7.4 0z" />
        </g>
        <path d="m4 5 2-3m-.5 4 2-3M17 3l2 3m-.6-4 2 3M4 11l2 3m-.5-4 2 3m9.5 0 2-3m-.5 4 2-3" stroke="#171717" strokeWidth=".8" />
      </>}
    </svg>
  )
}
