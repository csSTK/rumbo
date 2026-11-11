import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProposalOp } from './api'
import { type CardState, ProposalCard } from './ProposalCard'

export interface ChatItem {
  key: string
  role: 'user' | 'assistant'
  text: string
  proposal?: { messageId: string; summary: string; ops: ProposalOp[]; state: CardState; error: string | null }
}

export function MessageList({
  items,
  tool,
  canConfirm,
  busyId,
  onConfirm,
  onReject,
}: {
  items: ChatItem[]
  tool: string | null
  canConfirm: boolean
  busyId: string | null
  onConfirm: (messageId: string) => void
  onReject: (messageId: string) => void
}) {
  const { t } = useTranslation('assistant')
  const end = useRef<HTMLDivElement>(null)
  const size = items.length + items.reduce((n, i) => n + i.text.length, 0)
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [size, tool])

  return (
    <div className="chat__list">
      {items.length === 0 && <p className="chat__hint">{t('hint')}</p>}
      {items.map((item) => (
        <div key={item.key} className={`chat__message chat__message--${item.role}`}>
          {item.text && <p className="chat__bubble">{item.text}</p>}
          {item.proposal && (
            <ProposalCard
              summary={item.proposal.summary}
              ops={item.proposal.ops}
              state={item.proposal.state}
              canConfirm={canConfirm}
              busy={busyId === item.proposal.messageId}
              error={item.proposal.error}
              onConfirm={() => onConfirm(item.proposal!.messageId)}
              onReject={() => onReject(item.proposal!.messageId)}
            />
          )}
        </div>
      ))}
      {tool && <p className="chat__tool">{tool}</p>}
      <div ref={end} />
    </div>
  )
}
