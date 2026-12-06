const base = {
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
}

export const SparklesIcon = () => (
  <svg {...base}>
    <path d="M9.9 4.6 11 8.4a2 2 0 0 0 1.4 1.4l3.8 1.1-3.8 1.1a2 2 0 0 0-1.4 1.4L9.9 17.2 8.8 13.4a2 2 0 0 0-1.4-1.4L3.6 10.9l3.8-1.1a2 2 0 0 0 1.4-1.4ZM18 3v4M16 5h4M18 17v4M16 19h4" />
  </svg>
)
export const SendIcon = () => (
  <svg {...base}>
    <path d="m5 12 7-7 7 7M12 5v14" />
  </svg>
)
export const ChevronLeftIcon = () => (
  <svg {...base}>
    <path d="m15 5-7 7 7 7" />
  </svg>
)
export const CloseIcon = () => (
  <svg {...base}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)
export const TrashIcon = () => (
  <svg {...base}>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
  </svg>
)
