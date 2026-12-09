import type { CategoryInfo } from '@shared/types'

/** Tick what an integration is: To-Do List, Data Storage, … (several allowed). */
export function CategoryChecks({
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
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id])
  return (
    <div className="category-checks" role="group" aria-label="Categories">
      {categories.map((c) => (
        <label key={c.id} className={`category-check ${value.includes(c.id) ? 'on' : ''}`}>
          <input type="checkbox" checked={value.includes(c.id)} disabled={disabled} onChange={() => toggle(c.id)} />
          <span>{c.name}</span>
        </label>
      ))}
    </div>
  )
}
