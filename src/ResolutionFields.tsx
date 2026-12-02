import { useEffect, useState } from "react"
import {
  clamp, HEIGHT_CLAMP, HEIGHT_PRESETS, HEIGHT_SLIDER, PERCENT_CLAMP, PERCENT_PRESETS, PERCENT_SLIDER,
  type ResolutionMode, type ResolutionSettings,
} from "./resolution"

const MODES: { id: ResolutionMode; label: string }[] = [
  { id: "original", label: "Original" },
  { id: "height", label: "Height" },
  { id: "percent", label: "Scale" },
]

// ── Resolution options (image + video job types) ─────────────────────────────
// Sits under the quality slider: a mode switch, quick presets, then a slider
// plus a number box for any other value. Works for both down- and upscaling.

export function ResolutionFields({ value, onChange, disabled }: {
  value: ResolutionSettings
  onChange: (patch: Partial<ResolutionSettings>) => void
  disabled?: boolean
}) {
  const isHeight = value.mode === "height"
  const slider = isHeight ? HEIGHT_SLIDER : PERCENT_SLIDER
  const limits = isHeight ? HEIGHT_CLAMP : PERCENT_CLAMP
  const current = isHeight ? value.height : value.percent
  const presets = isHeight ? HEIGHT_PRESETS : PERCENT_PRESETS
  const unit = isHeight ? "p" : "%"

  // The number box keeps its own text so a half-typed value ("10" on the way to
  // "1080") isn't clamped mid-keystroke. It's committed on every valid change
  // and tidied up on blur.
  const [draft, setDraft] = useState(String(current))
  useEffect(() => { setDraft(String(current)) }, [current, value.mode])

  function commit(n: number) {
    onChange(isHeight ? { height: n } : { percent: n })
  }

  function onDraftChange(text: string) {
    setDraft(text)
    const n = Number(text)
    if (text !== "" && Number.isFinite(n) && n >= limits.min && n <= limits.max) commit(n)
  }

  function onDraftBlur() {
    const n = Number(draft)
    const next = Number.isFinite(n) && draft !== "" ? Math.round(clamp(n, limits.min, limits.max)) : current
    commit(next)
    setDraft(String(next))
  }

  const fillPct = ((clamp(current, slider.min, slider.max) - slider.min) / (slider.max - slider.min)) * 100

  const desc = value.mode === "original"
    ? "Keeps the original dimensions."
    : isHeight
      ? "Sets the shorter side, so portrait files work too. Aspect ratio is kept; going above the source upscales."
      : "Scales width and height together. Aspect ratio is kept; over 100% upscales."

  return (
    <div className="options-group">
      <div className="options-field">
        <span className="options-field-label">Size</span>
        <div className="format-tags" role="group" aria-label="Resolution">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`format-tag${value.mode === m.id ? " format-tag--active" : ""}`}
              aria-pressed={value.mode === m.id}
              disabled={disabled}
              onClick={() => onChange({ mode: m.id })}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {value.mode !== "original" && (
        <>
          <div className="options-field options-field--indented">
            <div className="format-tags" role="group" aria-label={isHeight ? "Height presets" : "Scale presets"}>
              {presets.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`format-tag${current === p ? " format-tag--active" : ""}`}
                  aria-pressed={current === p}
                  disabled={disabled}
                  onClick={() => commit(p)}
                >
                  {p}{unit}
                </button>
              ))}
            </div>
          </div>

          <div className="options-field options-field--indented">
            <input
              type="range"
              className="quality-slider"
              min={slider.min}
              max={slider.max}
              step={slider.step}
              value={clamp(current, slider.min, slider.max)}
              disabled={disabled}
              aria-label={isHeight ? "Height in pixels" : "Scale percentage"}
              aria-describedby="resolution-desc"
              style={{ "--quality-pct": `${fillPct}%` } as React.CSSProperties}
              onChange={(e) => commit(Number(e.target.value))}
            />
            <input
              type="number"
              className="resolution-input"
              min={limits.min}
              max={limits.max}
              step={isHeight ? 2 : 1}
              value={draft}
              disabled={disabled}
              aria-label={isHeight ? "Height in pixels" : "Scale percentage"}
              onChange={(e) => onDraftChange(e.target.value)}
              onBlur={onDraftBlur}
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur() }}
            />
            <span className="resolution-unit">{unit}</span>
          </div>
        </>
      )}

      <span id="resolution-desc" className="options-field-desc">{desc}</span>
    </div>
  )
}
