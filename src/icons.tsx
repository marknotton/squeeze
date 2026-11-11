interface IconProps {
  className?: string
}

export function ImageIcon({ className }: IconProps) {
  return (
    <svg className={`job-icon ${className ?? ""}`} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="5.5" cy="6" r="1.2" stroke="currentColor" strokeWidth="1.1" />
      <path d="M2 12l3.5-3.5a1 1 0 0 1 1.4 0L9 10.6l2-2a1 1 0 0 1 1.4 0L14 10.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function VideoIcon({ className }: IconProps) {
  return (
    <svg className={`job-icon ${className ?? ""}`} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6.5 5.8v4.4a.6.6 0 0 0 .92.5l3.4-2.2a.6.6 0 0 0 0-1l-3.4-2.2a.6.6 0 0 0-.92.5z" fill="currentColor" />
    </svg>
  )
}

export function GifIcon({ className }: IconProps) {
  return (
    <svg className={`job-icon ${className ?? ""}`} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.5 2.5v11M11.5 2.5v11" stroke="currentColor" strokeWidth="1.1" />
      <path d="M1.5 6h3M1.5 10h3M11.5 6h3M11.5 10h3" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}
