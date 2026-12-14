import type { AskArgs, AskResult } from "../schema/index.js"
import { OTHER_ID } from "../schema/input.js"

function labelFor(args: AskArgs, id: string): string {
  if (id === OTHER_ID) return "Other"
  if (args.input.type === "single_choice" || args.input.type === "multi_choice") {
    return args.input.options.find((o) => o.id === id)?.label ?? id
  }
  return id
}

function clip(text: string, max = 200): string {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function summarizeResult(args: AskArgs, r: AskResult): string {
  const note = r.note ? ` (note: ${clip(r.note)})` : ""
  switch (r.action) {
    case "approve":
      return `User approved "${args.title}".${note}`
    case "reject":
      return `User rejected "${args.title}".${note}`
    case "choose": {
      if (r.optionIds?.length) {
        const labels = r.optionIds.map((id) => (id === OTHER_ID && r.otherText ? `Other: "${clip(r.otherText)}"` : labelFor(args, id)))
        const detail = r.otherText && !r.optionIds.includes(OTHER_ID) ? ` (detail: "${clip(r.otherText)}")` : ""
        return `User selected: ${labels.join(", ")}${detail}.${note}`
      }
      if (r.optionId) {
        if (r.optionId === OTHER_ID) return r.otherText ? `User chose "${clip(r.otherText)}" (custom answer).${note}` : `User made a choice.${note}`
        const detail = r.otherText ? ` (detail: "${clip(r.otherText)}")` : ""
        return `User chose "${labelFor(args, r.optionId)}"${detail}.${note}`
      }
      return `User made a choice.${note}`
    }
    case "submit": {
      if (r.value !== undefined) return `User provided text: "${clip(r.value, 500)}".${note}`
      if (r.values) {
        const pairs = Object.entries(r.values).map(([k, v]) => `${k}=${clip(String(v), 80)}`)
        return `User submitted form: ${pairs.join(", ") || "(empty)"}.${note}`
      }
      return `User submitted.${note}`
    }
    case "cancel":
      return "User cancelled without answering."
    case "timeout": {
      const seen = r.lastSeenAt
        ? ` (form last seen ${new Date(r.lastSeenAt).toLocaleTimeString()} — its countdown pauses while the page is visible)`
        : ""
      return `No user response before the timeout${seen}; treat the question as unanswered and proceed accordingly.`
    }
  }
}
