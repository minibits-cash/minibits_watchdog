import { useState } from 'react'
import clsx from 'clsx'
import type { LndChannel, LndChannelStatus } from '@/lib/types'

const STATUS_STYLES: Record<LndChannelStatus, string> = {
  ACTIVE: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  INACTIVE: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  OPENING: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300',
  CLOSING: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  FORCE_CLOSING: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
}

const STATUS_LABELS: Record<LndChannelStatus, string> = {
  ACTIVE: 'active',
  INACTIVE: 'inactive',
  OPENING: 'opening',
  CLOSING: 'closing',
  FORCE_CLOSING: 'force closing',
}

const sat = (v: number | null) => (v === null ? '—' : v.toLocaleString('en-US'))

/** Peers are identified by a 66-char pubkey; show enough to recognise, not all of it. */
function peerLabel(c: LndChannel): string {
  if (c.peerAlias) return c.peerAlias
  return c.peer ? `${c.peer.slice(0, 10)}…${c.peer.slice(-4)}` : 'unknown peer'
}

/**
 * The peer label, click to copy the full pubkey — the alias is what you read and
 * the pubkey is what you paste into `lncli` or an explorer, so the visible text
 * and the copied text are deliberately not the same thing.
 *
 * The full pubkey stays in `title` regardless. The Clipboard API needs a secure
 * context, which localhost is, but the dashboard reached over a tunnel at a bare
 * LAN address is not — there the write rejects, and a tooltip you can select by
 * hand is the difference between degraded and useless.
 */
function PeerLabel({ c }: { c: LndChannel }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')

  if (!c.peer) {
    return (
      <span className="text-sm font-medium" style={{ color: 'var(--viz-ink)' }}>
        unknown peer
      </span>
    )
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(c.peer)
      setState('copied')
    } catch {
      setState('failed')
    }
    setTimeout(() => setState('idle'), 1500)
  }

  return (
    <button
      type="button"
      onClick={copy}
      title={`${c.peer}\nClick to copy`}
      className="rounded text-sm font-medium underline decoration-dotted underline-offset-2 hover:decoration-solid"
      style={{ color: 'var(--viz-ink)' }}
    >
      {peerLabel(c)}
      {state !== 'idle' && (
        <span className="ml-1.5 text-[11px] font-normal" style={{ color: 'var(--viz-muted)' }}>
          {state === 'copied' ? 'copied' : 'copy failed'}
        </span>
      )}
    </button>
  )
}

/**
 * A channel's balance split, drawn to scale.
 *
 * The bar is the point of this screen: a table of numbers does not show at a
 * glance that a channel is pinned at one end, and a channel with no outbound is
 * a channel that cannot pay a melt however healthy its capacity looks.
 *
 * Widths are percentages of capacity rather than of local+remote, so the
 * commitment fee and any in-flight HTLCs show up as the gap that they are —
 * those sats are real and belong to neither side yet.
 */
function BalanceBar({ c }: { c: LndChannel }) {
  const cap = c.capacitySat || 1
  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / cap) * 100))}%`

  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
      <div
        className="bg-emerald-500 dark:bg-emerald-600"
        style={{ width: pct(c.localSat) }}
        title={`local (outbound) ${sat(c.localSat)} sat`}
      />
      {c.unsettledSat > 0 && (
        <div
          className="bg-amber-400 dark:bg-amber-500"
          style={{ width: pct(c.unsettledSat) }}
          title={`in flight ${sat(c.unsettledSat)} sat`}
        />
      )}
      <div
        className="bg-sky-400 dark:bg-sky-700"
        style={{ width: pct(c.remoteSat) }}
        title={`remote (inbound) ${sat(c.remoteSat)} sat`}
      />
    </div>
  )
}

export function ChannelRow({ c }: { c: LndChannel }) {
  const uptimePct =
    c.uptimeSec !== null && c.lifetimeSec !== null && c.lifetimeSec > 0
      ? Math.round((c.uptimeSec / c.lifetimeSec) * 100)
      : null

  return (
    <div
      className="rounded-lg px-4 py-3"
      style={{ border: '1px solid var(--viz-grid)', background: 'var(--viz-surface)' }}
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex items-baseline gap-2">
          <span
            className={clsx(
              'inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium',
              STATUS_STYLES[c.status],
            )}
          >
            {STATUS_LABELS[c.status]}
          </span>
          <PeerLabel c={c} />
          {c.private && (
            <span className="text-[11px]" style={{ color: 'var(--viz-muted)' }}>
              private
            </span>
          )}
        </div>
        <div className="text-xs tabular-nums" style={{ color: 'var(--viz-muted)' }}>
          capacity {sat(c.capacitySat)} sat
        </div>
      </div>

      <BalanceBar c={c} />

      <div
        className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums"
        style={{ color: 'var(--viz-muted)' }}
      >
        <span>
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-500 align-middle" /> local{' '}
          {sat(c.localSat)}
        </span>
        <span>
          <span className="inline-block h-2 w-2 rounded-full bg-sky-400 align-middle" /> remote{' '}
          {sat(c.remoteSat)}
        </span>
        {c.unsettledSat > 0 && (
          <span title={`${c.htlcsIn} incoming, ${c.htlcsOut} outgoing`}>
            in flight {sat(c.unsettledSat)} ({c.htlcsIn}↓ {c.htlcsOut}↑)
          </span>
        )}
        {c.baseFeeMsat !== null && (
          <span title="Our outbound fee policy for this channel">
            fee {c.baseFeeMsat} msat + {c.feePpm} ppm
          </span>
        )}
        {uptimePct !== null && <span>uptime {uptimePct}%</span>}
        {c.limboSat !== null && (
          <span className="text-red-600 dark:text-red-400">
            limbo {sat(c.limboSat)}
            {c.blocksTilMaturity !== null && ` · ${c.blocksTilMaturity} blocks`}
          </span>
        )}
      </div>
    </div>
  )
}
