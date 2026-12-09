const GLYPHS: Record<string, { color: string; path: string }> = {
  'google calendar': {
    color: '#3b7cf0',
    path: 'M7 3v2M17 3v2M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 8h2m4 0h2m-8 4h2'
  },
  'google tasks': {
    color: '#2a78e4',
    path: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-4-9 3 3 5-6'
  },
  'google drive': {
    color: '#1f9d62',
    path: 'M9 4h6l7 12-3.5 4h-13L2 16 9 4Zm0 0 6.5 12H2m13-12L8.5 16M22 16H8.5l-3 4'
  },
  'local folder': {
    color: '#5b8def',
    path: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z'
  },
  'google sheets': {
    color: '#1e9e5a',
    path: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm-1 6h16M4 15h16M10 10v10'
  }
}

const COLORS: Record<string, string> = { notion: '#1f1f1f' }
const PALETTE = ['#5b6cf0', '#e0663a', '#1e9e5a', '#b04fd1', '#d14f7a', '#2f8fbf', '#c79a1e', '#6b7a8f']

function colorFor(name: string): string {
  const key = name.toLowerCase()
  if (COLORS[key]) return COLORS[key]
  let hash = 0
  for (const c of key) hash = (hash * 31 + c.charCodeAt(0)) >>> 0
  return PALETTE[hash % PALETTE.length]
}

/** Glyph for built-in apps, a colored initial for everything else. */
export function AppIcon({ name, size = 36 }: { name: string; size?: number }) {
  const glyph = GLYPHS[name.toLowerCase()]
  return (
    <span className="app-icon" style={{ width: size, height: size, background: glyph?.color ?? colorFor(name) }}>
      {glyph ? (
        <svg viewBox="0 0 24 24" width={size * 0.55} height={size * 0.55} aria-hidden>
          <path d={glyph.path} fill="none" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <span style={{ fontSize: size * 0.44 }}>{name.trim().charAt(0).toUpperCase() || '?'}</span>
      )}
    </span>
  )
}
