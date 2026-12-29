import { ArrowUp, Ellipsis, MessagesSquare, Sparkles, SquarePen, X } from 'lucide-react'

// Lucide per docs/DESIGN.md: 20px, 2px stroke, currentColor, decorative (aria-hidden is lucide's default).
export const SparklesIcon = () => <Sparkles size={20} strokeWidth={2} />
export const SendIcon = () => <ArrowUp size={20} strokeWidth={2} />
export const CloseIcon = () => <X size={20} strokeWidth={2} />
export const ChatsIcon = () => <MessagesSquare size={20} strokeWidth={2} />
export const NewChatIcon = () => <SquarePen size={20} strokeWidth={2} />
export const MoreIcon = () => <Ellipsis size={20} strokeWidth={2} />
