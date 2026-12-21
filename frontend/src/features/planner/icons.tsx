import { Route, X } from 'lucide-react'

// Lucide per docs/DESIGN.md: 20px, 2px stroke, currentColor, decorative (aria-hidden is lucide's default).
/** A route with two waypoints. */
export const DraftIcon = () => <Route size={20} strokeWidth={2} />

export const CloseIcon = () => <X size={20} strokeWidth={2} />
