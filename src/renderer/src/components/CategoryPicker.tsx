import { useEffect, useRef, useState } from 'react'
import type { CategoryInfo } from '@shared/types'

/** A dropdown with check marks: tick what an integration is used as (several allowed). */
export function CategoryPicker({
  categories,
  value,
  onChange,
  disabled
}: {
  categories: CategoryInfo[]
  value: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)

  // Close when clicking elsewhere or pressing Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id])
  // Keep the fixed order, whatever order they were ticked in.
  const chosen = categories.filter((c) => value.includes(c.id))

  return (
    <div className="picker" ref={root}>
      <button
        type="button"
        className={`picker-button ${chosen.length ? '' : 'empty'}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="picker-label">{chosen.length ? chosen.map((c) => c.name).join(', ') : 'What is it used as?'}</span>
        <span className="picker-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <ul className="picker-menu" role="listbox" aria-multiselectable="true" aria-label="Used as">
          {categories.map((c) => {
            const on = value.includes(c.id)
            return (
              <li key={c.id} role="option" aria-selected={on}>
                <button type="button" className={`picker-item ${on ? 'on' : ''}`} onClick={() => toggle(c.id)}>
                  <span className="picker-check" aria-hidden>{on ? '✓' : ''}</span>
                  <span className="picker-text">
                    <span>{c.name}</span>
                    <span className="muted picker-help">{c.description}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
