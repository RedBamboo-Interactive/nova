import { registerMessages, translate, useUiTranslation, type MessageValues } from "@redbamboo/ui"
import { catalogue, translations, revision, type MessageKey } from "./locales/catalogue.js"

registerMessages("nova", catalogue, translations, revision)

export function useUiText() {
  return useUiTranslation<MessageKey>("nova")
}

export function translateUi(key: MessageKey, values?: MessageValues) {
  return translate("nova", key, values)
}
