import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  getAlerts,
  getCollectorStatus,
  getDeltas,
  getLatestObservation,
  getTimeseries,
} from '@/lib/api'
import { formatAge, formatSat } from '@/lib/format'
import { StatusPill } from '@/components/StatusPill'
import { BlockHeight } from '@/components/BlockHeight'
import { StatTile } from '@/components/StatTile'
import { ChartCard } from '@/components/ChartCard'
import { AlertPanel } from '@/components/AlertPanel'
import { ReconciliationPanel } from '@/components/ReconciliationPanel'
import { ChangeCard, ReservesChangeCard } from '@/components/ChangeCard'
import { RangeFilter, RangeOption } from '@/components/RangeFilter'
import {
  OwnCapitalChart,
  ReservesVsEcashChart,
  SeriesTable,
  toRows,
} from '@/components/ReserveCharts'
import type {
  Alert,
  CollectorStatus,
  DeltaResponse,
  Observation,
  TimeseriesPoint,
} from '@/lib/types'

const POLL_MS = 30_000

/**
 * ONE range for the whole page — charts, tiles and both change cards.
 *
 * These used to be two independent controls, which meant the page could show a
 * 24h chart above a 1h change card and invite you to read one as the cause of
 * the other. Everything now answers the same question over the same window.
 *
 * Minutes throughout, because the range reaches 5 minutes and hours cannot
 * express that: the timeseries endpoint parses an integer, so a fractional hour
 * collapsed to 0 and silently fell back to 24h.
 */
const RANGES: RangeOption[] = [
  { label: '5 min', value: 5 },
  { label: '1h', value: 60 },
  { label: '6h', value: 360 },
  { label: '24h', value: 1440 },
  { label: '7d', value: 10_080 },
  { label: '30d', value: 43_200 },
]

export default function Dashboard() {
  const [minutes, setMinutes] = useState(1440)
  const [status, setStatus] = useState<CollectorStatus | null>(null)
  const [observation, setObservation] = useState<Observation | null>(null)
  const [points, setPoints] = useState<TimeseriesPoint[]>([])
  const [deltas, setDeltas] = useState<DeltaResponse | null>(null)
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loadedAt, setLoadedAt] = useState<Date | null>(null)
  const [refetching, setRefetching] = useState(false)

  const refresh = useCallback(
    async (m: number) => {
      setRefetching(true)
      try {
        const [s, o, ts, al, dl] = await Promise.all([
          getCollectorStatus(),
          getLatestObservation(),
          getTimeseries(m),
          getAlerts('FIRING'),
          getDeltas(m),
        ])
        setStatus(s)
        setObservation(o.observation)
        setPoints(ts.points)
        setAlerts(al.alerts)
        setDeltas(dl)
        setError(null)
        setLoadedAt(new Date())
      } catch (e: any) {
        setError(String(e?.message ?? e))
      } finally {
        setRefetching(false)
      }
    },
    [],
  )

  useEffect(() => {
    void refresh(minutes)
    const t = setInterval(() => void refresh(minutes), POLL_MS)
    return () => clearInterval(t)
  }, [refresh, minutes])

  const rows = useMemo(() => toRows(points), [points])
  const r = observation?.reconciliation ?? null

  /** msat → sat as a number, for tile arithmetic only. */
  const satNum = (msat: string) => Number(BigInt(msat) / 1000n)

  /**
   * Own capital falling is not in itself bad news.
   *
   * When a deposit that was already received gets minted into ecash, own capital
   * drops and `unclaimed` drops with it — routine operation, not a loss. Colouring
   * that red trains you to ignore the colour.
   *
   * So the tile keys its tone and its wording off `remaining` — own capital with
   * every explained term removed — rather than off the raw change.
   *
   * `remaining` is taken from /deltas AS SERVED, not re-derived here. This used
   * to compute `ownCapital − unclaimed`, which is that same identity missing five
   * of its seven terms. An on-chain deposit awaiting credit then read as a
   * six-figure "unexplained" GAIN in this tile while the card directly below it,
   * using the full identity, reported a small loss — the tile's own claim to
   * agree with the cards and the drift rules made the disagreement worse, not
   * better. One number now, from one computation.
   */
  const change = (() => {
    const d = deltas?.deltas
    if (!d) return null
    return {
      unexplained: satNum(d.remaining),
      unclaimed: satNum(d.unclaimed),
    }
  })()

  const rangeLabel = RANGES.find((x) => x.value === minutes)?.label ?? `${minutes}m`

  /** Outstanding ecash over the same window. Raw change — no floor, since this is
   *  volume rather than an alerting signal, and hiding a small real movement
   *  would lose information for no benefit. */
  const ecashChange = deltas?.deltas ? satNum(deltas.deltas.ecashIssued) : null

  /** Absorbs msat→sat rounding; real thresholds are calibrated in the rules. */
  const MATERIAL_SAT = 1_000

  const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toLocaleString('en-US')}`

  const capitalDelta = !change
    ? null
    : change.unexplained < -MATERIAL_SAT
      ? { text: `${signed(change.unexplained)} unexplained over ${rangeLabel}`, tone: 'bad' as const }
      : change.unexplained > MATERIAL_SAT
        ? { text: `${signed(change.unexplained)} over ${rangeLabel}`, tone: 'good' as const }
        : Math.abs(change.unclaimed) > MATERIAL_SAT
          ? {
              text: `${signed(change.unclaimed)} in unclaimed over ${rangeLabel}`,
              tone: 'neutral' as const,
            }
          : { text: `no material change over ${rangeLabel}`, tone: 'neutral' as const }

  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      <header className="mb-6 flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight" style={{ color: 'var(--viz-ink)' }}>
          Minibits Watchdog
        </h1>
        <div className="flex items-center gap-4 text-xs" style={{ color: 'var(--viz-muted)' }}>
          <span>
            <Link
              href="/channels"
              className="rounded hover:underline"
              title="Lightning channels — balances, status and fee policy"
            >
              LND <StatusPill status={status?.latestLndStatus ?? null} />
            </Link>{' '}
            mint <StatusPill status={status?.latestMintStatus ?? null} />
          </span>
          <BlockHeight
            tip={observation?.lnd?.blockHeight ?? null}
            syncedToChain={observation?.lnd?.syncedToChain ?? null}
            walletHeight={observation?.mints?.[0]?.walletSyncedHeight ?? null}
          />
          <span>last observation {formatAge(status?.latestObservedAt)}</span>
          <span>{loadedAt ? `refreshed ${loadedAt.toLocaleTimeString()}` : 'loading…'}</span>
        </div>
      </header>

      {error && (
        <div
          className="mb-5 rounded-lg px-4 py-3 text-sm"
          style={{
            border: '1px solid var(--status-critical)',
            color: 'var(--status-critical)',
          }}
        >
          <span aria-hidden>● </span>
          Cannot reach the watchdog API: {error}
        </div>
      )}

      <div className="mb-5">
        <AlertPanel alerts={alerts} />
      </div>

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label="Reserves"
          value={
            r
              ? formatSat(
                  (
                    BigInt(r.totalNodeBalance) +
                    BigInt(r.inflightForwarding) +
                    BigInt(r.coldStorage) +
                    BigInt(r.mintOnchain)
                  ).toString(),
                )
              : '—'
          }
          hint={
            r && BigInt(r.mintOnchain) > 0n
              ? `incl. ${formatSat(r.mintOnchain)} mint on-chain`
              : undefined
          }
        />
        {/*
          Deliberately toneless. Outstanding ecash rising or falling is business
          volume, not a health signal — colouring growth green would assert that
          more circulating ecash is good, which is not this tool's judgement, and
          status colours are reserved for conditions that are actually good or bad.
        */}
        <StatTile
          label="Ecash issued"
          value={formatSat(r?.mintBalance)}
          delta={ecashChange === null ? null : `${signed(ecashChange)} over ${rangeLabel}`}
          deltaTone="neutral"
        />
        <StatTile
          label="Own capital"
          value={formatSat(r?.ownCapital)}
          delta={capitalDelta?.text ?? null}
          deltaTone={capitalDelta?.tone ?? 'neutral'}
          hint={
            change && Math.abs(change.unclaimed) > MATERIAL_SAT && capitalDelta?.tone !== 'neutral'
              ? `${signed(change.unclaimed)} in unclaimed`
              : undefined
          }
        />
        <StatTile
          label="Proofs pending"
          value={formatSat(r?.proofsPending)}
          hint={`${observation?.mints?.[0]?.proofsPendingCount ?? 0} proofs in flight`}
        />
      </div>

      {/* The page's only range control. Everything below — and the deltas on the
          tiles above — answers over this window. */}
      <div className="mb-3">
        <RangeFilter
          label="Range"
          options={RANGES}
          value={minutes}
          onChange={setMinutes}
          trailing={`${rows.length} observations`}
        />
      </div>

      <div className="mb-5 grid gap-4 lg:grid-cols-2">
        <ChartCard
          title="Reserves vs ecash issued"
          subtitle="LND + cold storage + mint on-chain, against outstanding ecash liabilities"
          stale={refetching}
          table={<SeriesTable rows={rows} columns={['reserves', 'ecashIssued']} />}
        >
          <ReservesVsEcashChart rows={rows} />
        </ChartCard>

        <ChartCard
          title="Own capital"
          subtitle="Reserves − ecash issued + proofs pending. The gap between the lines is unclaimed."
          stale={refetching}
          table={<SeriesTable rows={rows} columns={['ownCapital', 'ownCapitalNet']} />}
        >
          <OwnCapitalChart rows={rows} />
        </ChartCard>
      </div>

      <div className="mb-5 grid gap-4 lg:grid-cols-2">
        <ReservesChangeCard data={deltas} error={error} stale={refetching} />
        <ChangeCard data={deltas} error={error} stale={refetching} />
      </div>

      <ReconciliationPanel
        r={r}
        lnd={observation?.lnd ?? null}
        mint={observation?.mints?.[0] ?? null}
      />

      {observation?.mintError && (
        <p className="mt-4 text-xs" style={{ color: 'var(--status-critical)' }}>
          <span aria-hidden>● </span>
          Last mint read failed: {observation.mintError}
        </p>
      )}
      {observation?.lndError && (
        <p className="mt-1 text-xs" style={{ color: 'var(--status-critical)' }}>
          <span aria-hidden>● </span>
          Last LND read failed: {observation.lndError}
        </p>
      )}
    </main>
  )
}
