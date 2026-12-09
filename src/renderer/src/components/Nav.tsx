import { useState, type ReactNode } from 'react'
import { errorMessage } from '../util'

/** One clickable line that opens the next level. */
export function NavRow({
  icon,
  title,
  meta,
  onClick
}: {
  icon?: ReactNode
  title: ReactNode
  meta?: ReactNode
  onClick: () => void
}) {
  return (
    <li>
      <button className="nav-row" onClick={onClick}>
        {icon}
        <span className="nav-text">
          <span className="nav-title">{title}</span>
          {meta && <span className="muted nav-meta">{meta}</span>}
        </span>
        <span className="nav-chevron" aria-hidden>›</span>
      </button>
    </li>
  )
}

/** Back link, title and actions at the top of a page below the home page. */
export function PageHead({
  back,
  onBack,
  title,
  subtitle,
  actions
}: {
  back: string
  onBack: () => void
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="page-head">
      <button className="btn small ghost back" onClick={onBack}>‹ {back}</button>
      <div className="page-title">
        <div>
          <h1>{title}</h1>
          {subtitle && <p className="muted">{subtitle}</p>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </div>
    </header>
  )
}

/** A small inline form to name something new or rename it. */
export function NameForm({
  initial = '',
  placeholder,
  submitLabel,
  onSubmit,
  onCancel
}: {
  initial?: string
  placeholder: string
  submitLabel: string
  onSubmit: (name: string) => Promise<unknown>
  onCancel: () => void
}) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <form
      className="name-form"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError(null)
        try {
          await onSubmit(name)
          onCancel()
        } catch (err) {
          setError(errorMessage(err))
          setBusy(false)
        }
      }}
    >
      <div className="name-row">
        <input
          autoFocus
          value={name}
          maxLength={40}
          placeholder={placeholder}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), onCancel())}
        />
        <button className="btn small primary" disabled={busy || !name.trim()}>{submitLabel}</button>
        <button type="button" className="btn small ghost" onClick={onCancel}>Cancel</button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

/** Delete with a confirm step; shows why when the server refuses. */
export function DeleteButton({ label, onDelete }: { label: string; onDelete: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (error) {
    return (
      <span className="inline-note">
        <span className="error">{error}</span>
        <button className="btn small ghost" onClick={() => (setError(null), setConfirm(false))}>OK</button>
      </span>
    )
  }
  if (!confirm) return <button className="btn small ghost danger" onClick={() => setConfirm(true)}>{label}</button>
  return (
    <span className="inline-note">
      <button className="btn small danger-solid" onClick={() => void onDelete().catch((e) => setError(errorMessage(e)))}>{label}</button>
      <button className="btn small ghost" onClick={() => setConfirm(false)}>Cancel</button>
    </span>
  )
}
