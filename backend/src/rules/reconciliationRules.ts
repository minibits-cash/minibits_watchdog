import { Rule, RuleDefaults, formatSat, numParam, satParam } from './types'
import { config } from '../config'

/**
 * One reconciliation row reduced to the single number the drift rule compares.
 *
 * `Remaining delta` is a difference of levels, so every term that is subtracted
 * from the delta is subtracted from the level here and the two definitions stay
 * one definition. Exported for the endpoint-selection test.
 */
export interface DriftRow {
    ownCapital: bigint
    unclaimed: bigint
    depositsAwaitingCredit: bigint
    dustReceived: bigint
    coldStorage: bigint
    provablyUnspendable: bigint
    mintFeesCollected: bigint
    proofsPending: bigint
    lnd: { channelUnsettledRemote: bigint } | null
    observation: { observedAt: Date }
}

export function driftLevel(r: DriftRow): bigint {
    return (
        r.ownCapital -
        r.unclaimed -
        r.depositsAwaitingCredit -
        r.dustReceived -
        r.coldStorage -
        r.provablyUnspendable -
        r.mintFeesCollected
    )
}

/**
 * The row in `block` whose level is the median.
 *
 * A real row, not a synthesised average, so every figure the alert quotes —
 * own capital, unclaimed, the timestamp — comes from one consistent observation
 * and can be looked up in the dashboard. Averaging the components separately
 * would produce a breakdown that does not add up to the total it explains.
 */
export function medianRow<T extends DriftRow>(block: T[]): T {
    return [...block].sort((a, b) => (driftLevel(a) < driftLevel(b) ? -1 : 1))[block.length >> 1]
}

/**
 * A row read while the books were NOT mid-transaction.
 *
 * The two noise sources both announce themselves, so a transient does not have
 * to be filtered out statistically — a tick carrying one can simply be declined
 * as an endpoint:
 *
 *   channelUnsettledRemote > 0   an outgoing HTLC has left channelLocal and
 *                                arrived nowhere reserves counts.
 *   proofsPending above floor    a melt's inputs are added back at face value
 *                                while the change is unissued.
 *
 * `floor` is the window's minimum proofsPending, not zero. The mint carries a
 * permanent residue of PENDING proofs from melts that stalled months ago; that
 * is a constant and harms nothing, and testing against zero would declare every
 * tick busy forever.
 *
 * A row with no LND snapshot is never quiet. Absent is not the same as zero:
 * the question cannot be answered for that tick, and answering it "no HTLCs"
 * would silently trust a reading that was never taken.
 */
export function isQuiet(r: DriftRow, floor: bigint): boolean {
    return r.lnd !== null && r.lnd.channelUnsettledRemote === 0n && r.proofsPending === floor
}

/**
 * Reserve drift: the core solvency rule. See SPEC.md §3.
 *
 * Measures `Remaining delta` as a RATE over a fixed window rather than per-tick,
 * so the number means the same thing regardless of collection interval or a
 * missed sample:
 *
 *   Remaining delta = Δ Own capital − Δ Unclaimed − Δ Deposits awaiting credit
 *                     − Δ Dust received − Δ Cold storage − Δ Unspendable ecash
 *                     − Δ Mint fees
 *   rate            = Remaining delta / elapsed hours
 *
 * Computed from the window endpoints, not by summing per-tick deltas, so gaps in
 * the series cannot accumulate error.
 *
 * ── Why the endpoints are block medians and not the outermost rows ───────────
 *
 * Because the series being measured is noisy on a tick timescale BY DESIGN, and
 * two raw endpoints have no noise rejection at all. A 6h window holds ~72
 * samples; reducing it to two and dividing turns any single odd sample into a
 * six-hour "rate".
 *
 * Measured over 6,210 production ticks (21.5 days), the noise is not measurement
 * error. It is real bookkeeping caught mid-transaction:
 *
 *   An outgoing HTLC with no proofs behind it — a forward, a rebalance, an
 *   operator payment. DOMINANT, by a wide margin: an outgoing HTLC is open on
 *   37.7% of ticks (median 4,914 sat, p95 122,226, max 1,824,758). It leaves
 *   `channelLocal` the moment it locks and arrives nowhere totalNodeBalance()
 *   counts, and nothing cancels it. In the per-tick excursion series this shows
 *   as `excursion` tracking `-unsettled_out` almost exactly while proofsPending
 *   sits flat on its stale residue.
 *
 *   A melt in flight. Rarer, but the source of the largest residual, and it is
 *   structurally one-sided. The wallet must hand over proofs covering
 *   amount + fee_reserve, and denominations mean it usually hands over MORE; the
 *   whole overshoot — unused fee reserve included — only comes back to it as
 *   fresh change proofs once the HTLC settles. Meanwhile `+ proofsPending` has
 *   added the inputs back at FACE VALUE, so own capital over-reads by everything
 *   the mint is going to return. Observed 2026-09-08: proofsPending 528,702
 *   above its residue floor against 301,828 of HTLC actually in flight, an
 *   over-read of ~227,000 sustained across the whole endpoint block.
 *
 *   Worse, the add-back does not need an HTLC at all to be wrong. It exists to
 *   cancel the `channelLocal` drop of a payment in progress. Proofs that go
 *   PENDING and then sit — a melt that stalls before routing, or one whose
 *   payment failed and has not yet been returned to the wallet as UNSPENT —
 *   produce the add-back with no drop to cancel, so the over-read is the full
 *   proof value for as long as they sit there. That is the shape seen here: the
 *   nearest PAID melt in that window settled in three seconds.
 *
 * Do NOT "fix" the first by adding unsettledLocal to totalNodeBalance. Tried and
 * measured: incoming HTLCs are open on 14.4% of ticks and reach 8,411,763 sat, so
 * it recognises inbound value before `unclaimed` books the liability and makes
 * the worst case far worse (-1,421,626 sat/h against -308,585 today). The
 * existing comment there is right.
 *
 * ── Choosing the block widths ────────────────────────────────────────────────
 *
 * A median rejects a transient only while the transient is a MINORITY of its
 * block, so a block must be wider than twice the longest transient that can move
 * the rate. Measured ceiling for a material one (>100k sat, either source): 18
 * ticks = 1.5h, with p90 at 3-7 ticks.
 *
 * The two blocks are NOT the same width, because they cost different things. The
 * leading block costs only span, which the rate divides out anyway. The trailing
 * block is the only one that DELAYS DETECTION: a real loss is not visible until
 * it covers more than half of it. So the leading block is bought generously and
 * the trailing one sparingly.
 *
 * Replayed over the same 21.5 days, injecting a sudden 250,000 sat loss at 70
 * points to time detection:
 *
 *                     false firings   detect   worst rate
 *     6h   raw              12           5m     -308,585   <- what was shipped
 *     6h   90m/90m           1          50m      -93,721
 *     6h   90m/30m median    1          20m      -77,566
 *     6h   90m/30m quiet     1           5m      -77,566   <- chosen
 *     48h  raw                3          10m      -38,036
 *     48h 240m/240m           0         130m         -417
 *     48h 240m/30m            0          25m       -1,377   <- chosen
 *
 * The trailing endpoint being a quiet row rather than a median removes the whole
 * latency cost of the 6h rule at no cost in false firings. The 48h rule is
 * unaffected either way — its 25 minutes is forEvaluations, not the endpoint.
 *
 * Two corrections were tried at the level instead of the endpoint and both were
 * WORSE, measured, so neither is here:
 *
 *   + min(unsettledIn, unsettledOut), the genuinely forwarded amount. Sound in
 *     principle and it does cut the raw worst case from -308,585 to -75,945, but
 *     it adds nothing once the endpoints are chosen properly.
 *
 *   Swapping `+ proofsPending` for `+ unsettledRemote`. This is EXACTLY neutral
 *     across a melt's whole lifecycle on paper — pre-lock, locked, and settled
 *     all reduce to the same base. It still made things worse, 1 false firing to
 *     6, because it trades a term that is almost always a constant residue for
 *     one that moves on 37.7% of ticks. The theoretical neutrality is swamped by
 *     the variance it introduces. A reminder that an identity being right on
 *     paper says nothing about the noise it carries.
 *
 * A STEADY drain — what a leak actually looks like — is not delayed at all, and
 * is sometimes found sooner. The median row sits at its block's midpoint, so the
 * span shortens with it and the rate is computed over the span actually measured.
 * Injected drains of 30,000 / 50,000 / 100,000 sat/h were detected within 15
 * minutes either way, the 30,000 case 15 minutes FASTER than with raw endpoints.
 * Only an instantaneous step pays, and only because half a trailing block must
 * elapse before it is a majority.
 *
 *   48h rule: a 240m leading block clears the 1.5h ceiling with margin and
 *             removes every replayed firing, 3 -> 0.
 *
 *   6h rule:  CANNOT clear it. Blocks are capped at a third of the window so they
 *             never overlap, which is 2h here, and a 1.5h transient can still
 *             carry a 2h block. 90m is where the benefit saturates.
 *
 * ponytail: the 6h rule keeps ~1 false CRITICAL per three weeks, floored by that
 * cap, and both rules pay 15 minutes on an instantaneous loss. Removing either
 * means correcting the identity rather than filtering it — subtracting what the
 * mint owes back on PENDING proofs, which CDK can supply from melt_request joined
 * to the PENDING melt_quote rows. That changes the core solvency identity and
 * every stored row's meaning, so it wants its own change and its own backfill,
 * not a rider on this one. A melt stuck long enough to trip it is anyway
 * `mint_proofs_pending_high`'s subject, not this rule's.
 *
 * The signature of the residual, so it is recognisable: a firing that clears well
 * inside the window length. Real drift cannot do that — a genuine step down holds
 * a 6h window below the threshold for a full 6h. The 2026-09-09..11 episode was
 * four such firings, each clearing in 15-70 minutes, while the 48h window over
 * the same period measured -313,201 where four real -40,000 sat/h excursions
 * would have put it near -2,000,000. They cancelled, so they were oscillation.
 *
 * The comparison baseline is NOT zero. The mint is legitimately over-capitalised
 * over time by Lightning routing fee income and by rounding Lightning fees up to
 * whole sats. (It is *not* over-capitalised by input fees — every keyset has
 * input_fee_ppk = 0.) Alerting against zero would drift into a permanent false
 * positive as volume grows, so `expectedDriftSatPerHour` is configurable and
 * calibrated from history.
 *
 * Value hysteresis: the bar to clear is higher than the bar to fire, so a rate
 * hovering at the threshold does not produce an endless fire/resolve stream.
 */
function makeReserveDriftRule(id: string, description: string, defaults: RuleDefaults): Rule {
    return {
        id,
        description,
        defaults,

        async evaluate({ observation, prisma, params, firingKeys }) {
            const unit = config.backingUnit
            const windowHours = numParam(params, 'windowHours', 6)
            const minSamples = numParam(params, 'minSamples', 4)
            const minSpanFraction = numParam(params, 'minSpanFraction', 0.5)

            const since = new Date(observation.observedAt.getTime() - windowHours * 3_600_000)

            const rows = await prisma.reconciliation.findMany({
                where: { unit, observation: { observedAt: { gte: since } } },
                orderBy: { id: 'asc' },
                include: {
                    observation: {
                        select: {
                            observedAt: true,
                            // Only the one field the quiet test needs; the LND
                            // snapshot's raw payload is large and unread here.
                            lnd: { select: { channelUnsettledRemote: true } },
                        },
                    },
                },
            })

            // Too little history to say anything. Silence here is correct:
            // asserting "no drift" from two samples would be worse than nothing.
            if (rows.length < minSamples) return []

            // Robust endpoints. Expressed in minutes rather than samples so they
            // mean the same thing if the collection interval changes, and capped
            // at a third of the window so the two blocks can never overlap on a
            // short history (at minSamples each block is 1 row and this reduces to
            // the old raw-endpoint behaviour exactly).
            //
            // Asymmetric on purpose — see the note above. The trailing block is
            // the only one that delays detection, so it is bought sparingly.
            const firstBlockMinutes = numParam(params, 'firstBlockMinutes', 90)
            const lastBlockMinutes = numParam(params, 'lastBlockMinutes', 30)
            const cap = Math.floor(rows.length / 3)
            const blockOf = (minutes: number) =>
                Math.max(1, Math.min(Math.ceil((minutes * 60_000) / config.collect.intervalMs), cap))
            const firstBlock = blockOf(firstBlockMinutes)
            const lastBlock = blockOf(lastBlockMinutes)

            // The leading endpoint is a block median: its job is to be
            // REPRESENTATIVE of the past, and a median is robust to transients
            // this code does not model as well as the two it does.
            //
            // The trailing endpoint is the newest QUIET row instead: its job is
            // to be CURRENT, and declining a busy tick costs nothing when a
            // quiet one is usually available. That is what buys the latency
            // back — a median of the trailing block cannot see a loss until it
            // covers half the block, while a quiet row sees it on the next tick.
            // Replayed, this is the whole 15-minute cost of the 6h rule: 20
            // minutes to detect a sudden loss becomes 5, with the false-firing
            // count and worst case unchanged.
            //
            // Falls back to the block median when the whole block was busy, so
            // a burst of activity degrades to the previous behaviour rather
            // than to no answer.
            const drift = rows.map((r) => ({ ...r, lnd: r.observation.lnd }))

            // The residue floor is measured over a TRAILING window, not the whole
            // rule window, because it is only ever used for the trailing endpoint
            // and it is an estimate of what the residue is NOW.
            //
            // Over 48h the residue reliably changes — a melt stalls, its proofs
            // stay PENDING forever, and the floor steps up. Measured against the
            // whole window, no recent tick can equal the old minimum, nothing
            // reads as quiet, and the rule silently falls back to the median for
            // the next two days. Observed on 2026-09-11: floor 162,547 against a
            // current 162,598, which cost the 48h rule its quiet endpoint
            // entirely. A 6h trailing window fixes it — detection of a sudden
            // loss goes from 25 to 10 minutes — and is still far longer than the
            // 1.5h ceiling on a live melt, so a melt can never set the floor.
            const floorSince =
                observation.observedAt.getTime() -
                numParam(params, 'floorWindowMinutes', 360) * 60_000
            const recent = drift.filter((r) => r.observation.observedAt.getTime() >= floorSince)
            const floor = (recent.length > 0 ? recent : drift).reduce(
                (m, r) => (r.proofsPending < m ? r.proofsPending : m),
                (recent.length > 0 ? recent : drift)[0].proofsPending,
            )

            const lastRows = drift.slice(drift.length - lastBlock)
            const first = medianRow(drift.slice(0, firstBlock))
            const last =
                [...lastRows].reverse().find((r) => isQuiet(r, floor)) ?? medianRow(lastRows)
            const elapsedMs = last.observation.observedAt.getTime() - first.observation.observedAt.getTime()

            // Guard against a window whose samples are all bunched at one end —
            // a short span makes the rate wildly over-sensitive. The median rows
            // sit inside the window rather than at its edges, so the reachable
            // span is shorter than windowHours by the two block widths; the
            // fraction is measured against that, not against the nominal window.
            const reachableMs = Math.max(
                windowHours * 3_600_000 - (firstBlockMinutes + lastBlockMinutes) * 60_000,
                (windowHours * 3_600_000) / 2,
            )
            if (elapsedMs < reachableMs * minSpanFraction) return []

            const deltaOwnCapital = last.ownCapital - first.ownCapital
            const deltaUnclaimed = last.unclaimed - first.unclaimed

            // The same liability as `unclaimed`, one step before CDK books it.
            // Omitting it here while reconciliation.ts subtracts it would put the
            // rule and the stored row back into disagreement — the exact class of
            // bug that let editing COLD_STORAGE_RESERVES fire a drift alert.
            const deltaAwaitingCredit =
                last.depositsAwaitingCredit - first.depositsAwaitingCredit
            const deltaDust = last.dustReceived - first.dustReceived

            // The operator-declared terms are subtracted here for the same reason
            // the stored column and /deltas subtract them: revising a declaration
            // steps own capital, and that step is explained, not drift.
            //
            // This rule previously omitted them, so it disagreed with both — and
            // editing COLD_STORAGE_RESERVES would have fired the very alert
            // .env.example promises it will not. One definition of "remaining
            // delta" now applies to the stored row, the dashboard and the alert.
            const deltaColdStorage = last.coldStorage - first.coldStorage
            const deltaUnspendable = last.provablyUnspendable - first.provablyUnspendable
            const deltaMintFees = last.mintFeesCollected - first.mintFeesCollected

            const remaining =
                deltaOwnCapital -
                deltaUnclaimed -
                deltaAwaitingCredit -
                deltaDust -
                deltaColdStorage -
                deltaUnspendable -
                deltaMintFees

            const declared = deltaColdStorage + deltaUnspendable + deltaMintFees
            const declaredNote =
                declared !== 0n ? ` Declared/known terms removed: ${formatSat(declared)} sat.` : ''

            const ratePerHour = (remaining * 3_600_000n) / BigInt(elapsedMs)

            // How continuously was the window actually observed? The endpoints
            // are real readings either way, so a gap does not invalidate the
            // measured change — but a rate quoted "per hour" across mostly
            // unobserved time invites the wrong conclusion, so it is stated
            // rather than hidden.
            let maxGapMs = 0
            for (let i = 1; i < rows.length; i++) {
                const gap =
                    rows[i].observation.observedAt.getTime() -
                    rows[i - 1].observation.observedAt.getTime()
                if (gap > maxGapMs) maxGapMs = gap
            }
            const gapNote =
                maxGapMs > config.collect.intervalMs * 3
                    ? ` NOTE: window contains a ${(maxGapMs / 3_600_000).toFixed(1)}h collection gap — ` +
                      `the endpoints are real, but the intervening period was unobserved.`
                    : ''

            const expected = satParam(params, 'expectedDriftSatPerHour', 0)
            const fireBelow = expected - satParam(params, 'toleranceSatPerHour', 10_000)
            const clearBelow = expected - satParam(params, 'clearToleranceSatPerHour', 5_000)

            // Wider band to clear than to fire.
            const threshold = firingKeys.has(unit) ? clearBelow : fireBelow

            if (ratePerHour >= threshold) return []

            return [
                {
                    dedupeKey: unit,
                    title: `Reserve drift ${formatSat(ratePerHour)} sat/h over ${windowHours}h (${unit})`,
                    detail:
                        `Remaining delta ${formatSat(remaining)} sat across ${(elapsedMs / 3_600_000).toFixed(1)}h. ` +
                        `Expected ${formatSat(expected)} sat/h, alert below ${formatSat(fireBelow)} sat/h. ` +
                        `Δ own capital ${formatSat(deltaOwnCapital)} sat, Δ unclaimed ${formatSat(deltaUnclaimed)} sat` +
                        (deltaAwaitingCredit !== 0n
                            ? `, Δ deposits awaiting credit ${formatSat(deltaAwaitingCredit)} sat.`
                            : '.') +
                        declaredNote +
                        gapNote,
                    context: {
                        unit,
                        windowHours,
                        samples: rows.length,
                        firstBlockSamples: firstBlock,
                        lastBlockSamples: lastBlock,
                        lastEndpointQuiet: isQuiet(last, floor),
                        firstAt: first.observation.observedAt.toISOString(),
                        lastAt: last.observation.observedAt.toISOString(),
                        ratePerHourSat: (ratePerHour / 1000n).toString(),
                        remainingSat: (remaining / 1000n).toString(),
                        maxGapMs,
                    },
                },
            ]
        },
    }
}

/** Sharp drop over a short window. */
export const reserveDriftShort = makeReserveDriftRule(
    'reserve_drift_short',
    'Reserve declining sharply over a short window',
    {
        severity: 'CRITICAL',
        forEvaluations: 2,
        clearEvaluations: 3,
        cooldownSeconds: 3600,
        params: {
            windowHours: 6,
            minSamples: 4,
            // Leading block capped at a third of the window in practice.
            firstBlockMinutes: 90,
            lastBlockMinutes: 30,
            floorWindowMinutes: 360,
            expectedDriftSatPerHour: 0,
            toleranceSatPerHour: 20_000,
            clearToleranceSatPerHour: 10_000,
        },
    },
)

/** Slow bleed that a short window would never notice. */
export const reserveDriftLong = makeReserveDriftRule(
    'reserve_drift_long',
    'Reserve declining slowly over a long window',
    {
        severity: 'WARNING',
        forEvaluations: 3,
        clearEvaluations: 3,
        cooldownSeconds: 21_600,
        params: {
            windowHours: 48,
            minSamples: 24,
            // Wider than 2x the 1.5h transient ceiling, so a transient can never
            // be the majority of the leading block. Removes every replayed firing.
            firstBlockMinutes: 240,
            lastBlockMinutes: 30,
            floorWindowMinutes: 360,
            expectedDriftSatPerHour: 0,
            toleranceSatPerHour: 2_000,
            clearToleranceSatPerHour: 1_000,
        },
    },
)

export const reconciliationRules = [reserveDriftShort, reserveDriftLong]
