import { useEffect, useState } from 'react'
import Link from 'next/link'
import { getLatestObservation } from '@/lib/api'
import { formatAge } from '@/lib/format'
import { ChannelRow } from '@/components/ChannelRow'
import type { LndChannel, LndChannelStatus, LndFeeSums, Observation } from '@/lib/types'

const POLL_MS = 30_000

/**
 * Sorted so the rows that need attention are not buried under thirty healthy
 * ones, and only then by size. Force-closing first because those funds are
 * timelocked; inactive next because an inactive channel is capacity the mint
 * cannot actually use.
 */
const STATUS_ORDER: Record<LndChannelStatus, number> = {
  FORCE_CLOSING: 0,
  CLOSING: 1,
  INACTIVE: 2,
  OPENING: 3,
  ACTIVE: 4,
}

function sortChannels(channels: LndChannel[]): LndChannel[] {
  return [...channels].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.capacitySat - a.capacitySat,
  )
}

const num = (v: number) => v.toLocaleString('en-US')

function Card({
  label,
  value,
  sub,
  hint,
}: {
  label: string
  value: string
  sub?: string
  hint?: string
}) {
  return (
    <div
      className="rounded-lg px-4 py-3"
      style={{ border: '1px solid var(--viz-grid)', background: 'var(--viz-surface)' }}
      title={hint}
    >
      <div className="text-xs" style={{ color: 'var(--viz-muted)' }}>
        {label}
      </div>
      <div className="mt-1 text-lg tabular-nums" style={{ color: 'var(--viz-ink)' }}>
        {value}
      </div>
      {sub && (
        <div className="mt-0.5 text-xs tabular-nums" style={{ color: 'var(--viz-muted)' }}>
          {sub}
        </div>
      )}
    </div>
  )
}

/**
 * FeeReport's three sums are ROLLING windows, not calendar periods — lnd's proto
 * defines them as revenue collected "over the past 24 hrs / 1 week / 1 month",
 * measured back from now. Labelling them "this week" would be wrong on any day
 * but Sunday, so they are named for the window they actually cover.
 *
 * The week is the headline because a day is too short to be a trend at this
 * node's forwarding volume and a month is too slow to notice a channel going
 * inactive.
 */
function Totals({ channels, fees }: { channels: LndChannel[]; fees: LndFeeSums | null }) {
  // Only channels lnd counts as open hold spendable balance; a closing one's
  // funds are in limbo and summing them here would overstate what can be paid.
  const open = channels.filter((c) => c.status === 'ACTIVE' || c.status === 'INACTIVE')
  const sum = (f: (c: LndChannel) => number) => open.reduce((t, c) => t + f(c), 0)

  return (
    <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Card
        label="Channels"
        value={`${open.length} open`}
        sub={`${channels.length - open.length} pending`}
      />
      <Card
        label="Routing fees · past 7 days"
        value={fees ? `${num(fees.weekSat)} sat` : '—'}
        sub={fees ? `${num(fees.daySat)} past 24h · ${num(fees.monthSat)} past month` : undefined}
        hint={
          'Forwarding revenue for the whole node, over rolling windows ending now. ' +
          'FeeReport does not break it down per channel — that needs ForwardingHistory, ' +
          'which the watchdog does not collect. Each row shows its fee policy instead.'
        }
      />
      <Card label="Outbound (local)" value={`${num(sum((c) => c.localSat))} sat`} />
      <Card label="Inbound (remote)" value={`${num(sum((c) => c.remoteSat))} sat`} />
    </div>
  )
}

export default function Channels() {
  const [observation, setObservation] = useState<Observation | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const { observation } = await getLatestObservation()
        if (!cancelled) {
          setObservation(observation)
          setError(null)
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!cancelled) setLoaded(true)
      }
    }
    void load()
    const id = setInterval(load, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

  const lnd = observation?.lnd ?? null
  const channels = lnd?.channels ?? null
  const fees = lnd?.feeSums ?? null

  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      <header className="mb-6 flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <Link href="/" className="text-sm hover:underline" style={{ color: 'var(--viz-muted)' }}>
            ← Watchdog
          </Link>
          <h1 className="text-xl font-semibold tracking-tight" style={{ color: 'var(--viz-ink)' }}>
            Lightning channels
          </h1>
        </div>
        <div className="flex items-center gap-4 text-xs" style={{ color: 'var(--viz-muted)' }}>
          {lnd && <span>lnd {lnd.version}</span>}
          <span>as of {formatAge(observation?.observedAt)}</span>
        </div>
      </header>

      {error && (
        <div
          className="mb-5 rounded-lg px-4 py-3 text-sm"
          style={{ border: '1px solid var(--status-critical)', color: 'var(--status-critical)' }}
        >
          <span aria-hidden>● </span>
          Cannot reach the watchdog API: {error}
        </div>
      )}

      {channels === null ? (
        <div className="rounded-lg px-4 py-8 text-center text-sm" style={{ color: 'var(--viz-muted)' }}>
          {!loaded
            ? 'Loading…'
            : lnd
              ? 'LND did not answer ListChannels on the last observation.'
              : 'No LND snapshot in the last observation.'}
        </div>
      ) : channels.length === 0 ? (
        <div className="rounded-lg px-4 py-8 text-center text-sm" style={{ color: 'var(--viz-muted)' }}>
          The node has no channels.
        </div>
      ) : (
        <>
          <Totals channels={channels} fees={fees} />
          <div className="flex flex-col gap-2">
            {sortChannels(channels).map((c) => (
              <ChannelRow key={c.channelPoint || c.chanId} c={c} />
            ))}
          </div>
        </>
      )}
    </main>
  )
}
