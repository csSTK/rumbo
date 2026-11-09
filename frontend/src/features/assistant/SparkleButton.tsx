import type { Ref } from 'react'
import { SparklesIcon } from './icons'

/** The 44 px accent button that opens the assistant. */
export function SparkleButton({ onClick, buttonRef }: { onClick: () => void; buttonRef?: Ref<HTMLButtonElement> }) {
  return (
    <button ref={buttonRef} type="button" className="sparkle-button" aria-label="Ask the assistant" onClick={onClick}>
      <SparklesIcon />
    </button>
  )
}
