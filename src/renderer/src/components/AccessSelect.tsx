import type { Access } from '@shared/types'

export const ACCESS_OPTIONS: { id: Access; label: string }[] = [
  { id: 'none', label: 'No access' },
  { id: 'read', label: 'Read' },
  { id: 'write', label: 'Write' },
  { id: 'both', label: 'Read & write' },
  { id: 'admin', label: 'Admin (sensitive)' }
]

/** What Claude or the email agent may do with one account. */
export function AccessSelect({
  label,
  title,
  value,
  onChange,
  disabled
}: {
  label: string
  title: string
  value: Access
  onChange: (access: Access) => void
  disabled?: boolean
}) {
  return (
    <label className={`access ${value === 'none' ? 'off' : ''} ${value === 'admin' ? 'admin' : ''}`} title={title}>
      <span className="access-label">{label}</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as Access)}>
        {ACCESS_OPTIONS.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
    </label>
  )
}
