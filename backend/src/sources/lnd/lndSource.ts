import { getLndClient } from './lndClient'
import { Source } from '../types'
import { amountToMsat, satToMsat } from '../../utils/money'
import { log } from '../../services/logService'

/**
 * One channel, trimmed to what is worth keeping every five minutes.
 *
 * NOT verbatim ListChannels. That response carries constraints, commitment
 * details and alias lists that never change and would triple the per-tick cost
 * of `raw` for nothing. What is kept is what moves (balances, HTLCs, uptime) or
 * what identifies (chan id, peer, capacity), plus the fee policy merged in from
 * FeeReport so the screen does not need a second join.
 *
 * Amounts are SAT, as lnd states them. The msat convention elsewhere in this
 * file exists because those values feed the reconciliation identity; these do
 * not, and converting them would invite the two to be mixed.
 */
export type LndChannelStatus = 'ACTIVE' | 'INACTIVE' | 'OPENING' | 'CLOSING' | 'FORCE_CLOSING'

export interface LndChannel {
    status: LndChannelStatus
    /** Empty for a channel that has no short id yet — opening or closing. */
    chanId: string
    channelPoint: string
    peer: string
    peerAlias: string | null
    capacitySat: number
    localSat: number
    remoteSat: number
    unsettledSat: number
    /** Pending HTLCs by direction — the decomposition the aggregate cannot give. */
    htlcsIn: number
    htlcsOut: number
    htlcInSat: number
    htlcOutSat: number
    private: boolean
    initiator: boolean
    /** Seconds. uptime/lifetime is the peer's availability. Null when pending. */
    uptimeSec: number | null
    lifetimeSec: number | null
    totalSentSat: number | null
    totalReceivedSat: number | null
    /** Our outbound fee policy, from FeeReport. Null if it had no row. */
    baseFeeMsat: number | null
    feePpm: number | null
    /** Force-closing only: funds still timelocked, and the wait remaining. */
    limboSat: number | null
    blocksTilMaturity: number | null
}

/** Node-wide forwarding income. FeeReport gives these totals, not per channel. */
export interface LndFeeSums {
    daySat: number
    weekSat: number
    monthSat: number
}

export interface LndReading {
    // ChannelBalanceResponse
    channelLocal: bigint
    channelRemote: bigint
    channelUnsettledLocal: bigint
    channelUnsettledRemote: bigint
    channelPendingOpenLocal: bigint
    channelPendingOpenRemote: bigint

    // WalletBalanceResponse
    onchainTotal: bigint
    onchainConfirmed: bigint
    onchainUnconfirmed: bigint
    onchainLocked: bigint
    onchainReservedAnchor: bigint

    // PendingChannelsResponse
    limbo: bigint
    pendingOpenCount: number
    pendingForceCloseCount: number
    waitingCloseCount: number

    // GetInfoResponse
    blockHeight: number
    syncedToChain: boolean
    syncedToGraph: boolean
    numActiveChannels: number
    numInactiveChannels: number
    numPendingChannels: number
    version: string

    /**
     * Open channels, trimmed. Empty means lnd answered with no channels;
     * `channelsAvailable` false means it did not answer at all.
     */
    channels: LndChannel[]
    channelsAvailable: boolean
    feeSums: LndFeeSums

    raw: Record<string, unknown>
}

/**
 * Read a field that must exist, trying camelCase and snake_case spellings.
 *
 * Deliberately throws rather than defaulting to zero. If LND renames a field
 * across versions, a silent zero would be recorded as a real balance and show
 * up as a large fabricated deficit — the exact false alarm this tool exists to
 * avoid. Failing the read instead surfaces it as a collector error.
 *
 * Presence is tested on the key, not the value: lnrpc types several balance
 * fields as nullable, and a null there means "genuinely empty" (a node with no
 * channels), which is zero. Only an absent key indicates a schema change.
 */
function req(obj: any, ...names: string[]): any {
    if (obj === null || obj === undefined) {
        throw new Error(`LND response missing (looking for ${names.join(' / ')})`)
    }
    for (const name of names) {
        if (name in obj) return obj[name]
    }
    throw new Error(
        `LND response missing expected field ${names.join(' / ')}; present keys: ${Object.keys(obj).join(', ')}`,
    )
}

/** Optional field — genuinely absent in some LND builds, zero is correct. */
function opt(obj: any, ...names: string[]): any {
    if (!obj) return undefined
    for (const name of names) {
        const v = obj[name]
        if (v !== undefined && v !== null) return v
    }
    return undefined
}

function count(v: unknown): number {
    return Array.isArray(v) ? v.length : 0
}

/**
 * Funds still encumbered in force-closing channels, EXCLUDING HTLCs that have
 * already matured.
 *
 * LND credits a swept HTLC to the on-chain wallet before it removes that HTLC
 * from `total_limbo_balance` — observed lag, ~15 minutes. Since reserves are
 * `channelLocal + onchainTotal + limbo`, the same sats sit in two terms for the
 * duration and reserves are overstated by the swept amount, then drop back.
 *
 * That transient is worse than it sounds: the drift rules difference the
 * ENDPOINTS of a window, so an inflated reading at a window's start poisons
 * every evaluation until it ages out — a 15-minute artifact produced a 6-hour
 * CRITICAL alert (observed 2026-08-14 23:02, and again at 01:37).
 *
 * `blocksTilMaturity <= 0` is the discriminator: an HTLC past maturity has been
 * (or is being) swept, so the wallet already accounts for it. Verified against
 * the real payloads of both incidents — with this applied, the +199,812 and
 * −200,028 steps collapse to −216, exactly the sweep fee.
 *
 * NOT `recoveredBalance`: that is the cumulative total already recovered from
 * the channel and can exceed `limboBalance` outright, so subtracting it is
 * meaningless. It tracks limbo down rather than leading it.
 *
 * Clamped at zero — a negative reserve component is never a sane reading, and
 * this is arithmetic across two independently-updated LND fields.
 */
function effectiveLimbo(pendingChannels: any): bigint {
    const total = BigInt(req(pendingChannels, 'totalLimboBalance', 'total_limbo_balance') ?? 0)

    const channels =
        opt(pendingChannels, 'pendingForceClosingChannels', 'pending_force_closing_channels') ?? []

    let matured = 0n
    for (const ch of Array.isArray(channels) ? channels : []) {
        const htlcs = opt(ch, 'pendingHtlcs', 'pending_htlcs') ?? []
        for (const h of Array.isArray(htlcs) ? htlcs : []) {
            // Absent maturity data must not be read as "matured" — default to
            // still-encumbered, which keeps the sats counted rather than
            // silently dropping them from reserves.
            const blocks = Number(opt(h, 'blocksTilMaturity', 'blocks_til_maturity') ?? 1)
            if (blocks <= 0) matured += BigInt(opt(h, 'amount') ?? 0)
        }
    }

    const effective = total - matured
    return effective > 0n ? effective : 0n
}

function num(v: unknown): number {
    return v === null || v === undefined ? 0 : Number(v)
}

/**
 * Merge ListChannels with the fee policy from FeeReport.
 *
 * Joined on chan id, falling back to channel point: lnd states chan ids as
 * decimal strings in both responses, but a node that has only ever had the
 * channel point indexed (or a version that renders the id differently) would
 * otherwise silently lose every fee policy. A missing policy is recorded as
 * null rather than zero — zero is a real, meaningful fee.
 */
export function mapChannels(listChannels: any, feeReport: any, pendingChannels: any): LndChannel[] {
    const fees = new Map<string, any>()
    for (const f of opt(feeReport, 'channelFees', 'channel_fees') ?? []) {
        const id = opt(f, 'chanId', 'chan_id')
        const point = opt(f, 'channelPoint', 'channel_point')
        if (id !== undefined) fees.set(String(id), f)
        if (point !== undefined) fees.set(String(point), f)
    }

    const open = ((opt(listChannels, 'channels') ?? []) as any[]).map((c): LndChannel => {
        const chanId = String(opt(c, 'chanId', 'chan_id') ?? '')
        const channelPoint = String(opt(c, 'channelPoint', 'channel_point') ?? '')
        const fee = fees.get(chanId) ?? fees.get(channelPoint)
        const htlcs = (opt(c, 'pendingHtlcs', 'pending_htlcs') ?? []) as any[]
        const incoming = htlcs.filter((h) => Boolean(opt(h, 'incoming')))
        const outgoing = htlcs.filter((h) => !opt(h, 'incoming'))
        const sum = (xs: any[]) => xs.reduce((t, h) => t + num(opt(h, 'amount')), 0)

        return {
            status: opt(c, 'active') ? 'ACTIVE' : 'INACTIVE',
            chanId,
            channelPoint,
            peer: String(opt(c, 'remotePubkey', 'remote_pubkey') ?? ''),
            peerAlias: (opt(c, 'peerAlias', 'peer_alias') as string) || null,
            capacitySat: num(opt(c, 'capacity')),
            localSat: num(opt(c, 'localBalance', 'local_balance')),
            remoteSat: num(opt(c, 'remoteBalance', 'remote_balance')),
            unsettledSat: num(opt(c, 'unsettledBalance', 'unsettled_balance')),
            htlcsIn: incoming.length,
            htlcsOut: outgoing.length,
            htlcInSat: sum(incoming),
            htlcOutSat: sum(outgoing),
            private: Boolean(opt(c, 'private') ?? false),
            initiator: Boolean(opt(c, 'initiator') ?? false),
            uptimeSec: num(opt(c, 'uptime')),
            lifetimeSec: num(opt(c, 'lifetime')),
            totalSentSat: num(opt(c, 'totalSatoshisSent', 'total_satoshis_sent')),
            totalReceivedSat: num(opt(c, 'totalSatoshisReceived', 'total_satoshis_received')),
            baseFeeMsat: fee ? num(opt(fee, 'baseFeeMsat', 'base_fee_msat')) : null,
            feePpm: fee ? num(opt(fee, 'feePerMil', 'fee_per_mil')) : null,
            limboSat: null,
            blocksTilMaturity: null,
        }
    })

    // A channel that is opening or closing is absent from ListChannels but is
    // still the operator's money, and "closing" is one of the states the screen
    // has to show. PendingChannels wraps the common fields in `.channel`.
    const pending = (wrapper: any, status: LndChannelStatus): LndChannel[] =>
        ((wrapper ?? []) as any[]).map((p): LndChannel => {
            const ch = opt(p, 'channel') ?? {}
            return {
                status,
                chanId: '',
                channelPoint: String(opt(ch, 'channelPoint', 'channel_point') ?? ''),
                peer: String(opt(ch, 'remoteNodePub', 'remote_node_pub') ?? ''),
                peerAlias: null,
                capacitySat: num(opt(ch, 'capacity')),
                localSat: num(opt(ch, 'localBalance', 'local_balance')),
                remoteSat: num(opt(ch, 'remoteBalance', 'remote_balance')),
                unsettledSat: 0,
                htlcsIn: 0,
                htlcsOut: 0,
                htlcInSat: 0,
                htlcOutSat: 0,
                private: Boolean(opt(ch, 'private') ?? false),
                initiator: false,
                uptimeSec: null,
                lifetimeSec: null,
                totalSentSat: null,
                totalReceivedSat: null,
                baseFeeMsat: null,
                feePpm: null,
                limboSat: num(opt(p, 'limboBalance', 'limbo_balance')) || null,
                blocksTilMaturity: num(opt(p, 'blocksTilMaturity', 'blocks_til_maturity')) || null,
            }
        })

    return [
        ...open,
        ...pending(opt(pendingChannels, 'pendingOpenChannels', 'pending_open_channels'), 'OPENING'),
        ...pending(opt(pendingChannels, 'waitingCloseChannels', 'waiting_close_channels'), 'CLOSING'),
        ...pending(
            opt(pendingChannels, 'pendingForceClosingChannels', 'pending_force_closing_channels'),
            'FORCE_CLOSING',
        ),
    ]
}

export class LndSource implements Source<LndReading> {
    readonly name = 'lnd'

    async collect(): Promise<LndReading> {
        const lnd = getLndClient().lightning

        // listChannels and feeReport are for the channel screen, not for the
        // reconciliation identity — nothing in `raw` feeds a balance. So they are
        // allowed to fail without failing the tick: losing the channel list must
        // not cost a solvency observation. Every other call still throws.
        const [channelBalance, walletBalance, pendingChannels, info, listChannels, feeReport] =
            await Promise.all([
                lnd.channelBalance({}),
                lnd.walletBalance({}),
                lnd.pendingChannels({}),
                lnd.getInfo({}),
                lnd.listChannels({}).catch((e: unknown) => {
                    log.warn('[LndSource] listChannels failed, channel list omitted', {
                        error: String(e),
                    })
                    return null
                }),
                lnd.feeReport({}).catch((e: unknown) => {
                    log.warn('[LndSource] feeReport failed, fee policy omitted', {
                        error: String(e),
                    })
                    return null
                }),
            ])

        log.trace('[LndSource] raw responses', { channelBalance, walletBalance })

        const reading: LndReading = {
            // localBalance/remoteBalance are Amount { sat, msat }; the older
            // top-level `balance` field is plain sat and is not used here.
            channelLocal: amountToMsat(req(channelBalance, 'localBalance', 'local_balance')),
            channelRemote: amountToMsat(req(channelBalance, 'remoteBalance', 'remote_balance')),
            channelUnsettledLocal: amountToMsat(
                req(channelBalance, 'unsettledLocalBalance', 'unsettled_local_balance'),
            ),
            channelUnsettledRemote: amountToMsat(
                req(channelBalance, 'unsettledRemoteBalance', 'unsettled_remote_balance'),
            ),
            channelPendingOpenLocal: amountToMsat(
                req(channelBalance, 'pendingOpenLocalBalance', 'pending_open_local_balance'),
            ),
            channelPendingOpenRemote: amountToMsat(
                req(channelBalance, 'pendingOpenRemoteBalance', 'pending_open_remote_balance'),
            ),

            // WalletBalance fields are plain sat strings.
            onchainTotal: satToMsat(req(walletBalance, 'totalBalance', 'total_balance')),
            onchainConfirmed: satToMsat(req(walletBalance, 'confirmedBalance', 'confirmed_balance')),
            onchainUnconfirmed: satToMsat(req(walletBalance, 'unconfirmedBalance', 'unconfirmed_balance')),
            onchainLocked: satToMsat(opt(walletBalance, 'lockedBalance', 'locked_balance') ?? '0'),
            onchainReservedAnchor: satToMsat(
                opt(walletBalance, 'reservedBalanceAnchorChan', 'reserved_balance_anchor_chan') ?? '0',
            ),

            limbo: satToMsat(effectiveLimbo(pendingChannels)),
            pendingOpenCount: count(opt(pendingChannels, 'pendingOpenChannels', 'pending_open_channels')),
            pendingForceCloseCount: count(
                opt(pendingChannels, 'pendingForceClosingChannels', 'pending_force_closing_channels'),
            ),
            waitingCloseCount: count(opt(pendingChannels, 'waitingCloseChannels', 'waiting_close_channels')),

            blockHeight: Number(req(info, 'blockHeight', 'block_height')),
            syncedToChain: Boolean(opt(info, 'syncedToChain', 'synced_to_chain') ?? false),
            syncedToGraph: Boolean(opt(info, 'syncedToGraph', 'synced_to_graph') ?? false),
            numActiveChannels: Number(opt(info, 'numActiveChannels', 'num_active_channels') ?? 0),
            numInactiveChannels: Number(opt(info, 'numInactiveChannels', 'num_inactive_channels') ?? 0),
            numPendingChannels: Number(opt(info, 'numPendingChannels', 'num_pending_channels') ?? 0),
            version: String(opt(info, 'version') ?? 'unknown'),

            channels: listChannels ? mapChannels(listChannels, feeReport, pendingChannels) : [],
            channelsAvailable: listChannels !== null,
            feeSums: {
                daySat: num(opt(feeReport, 'dayFeeSum', 'day_fee_sum')),
                weekSat: num(opt(feeReport, 'weekFeeSum', 'week_fee_sum')),
                monthSat: num(opt(feeReport, 'monthFeeSum', 'month_fee_sum')),
            },

            raw: {
                channelBalance,
                walletBalance,
                // Channel arrays can be large and are not needed verbatim; keep the
                // aggregate and the per-channel identifiers only.
                pendingChannels: {
                    totalLimboBalance: opt(pendingChannels, 'totalLimboBalance', 'total_limbo_balance'),
                    pendingOpenChannels: opt(pendingChannels, 'pendingOpenChannels', 'pending_open_channels'),
                    pendingForceClosingChannels: opt(
                        pendingChannels,
                        'pendingForceClosingChannels',
                        'pending_force_closing_channels',
                    ),
                    waitingCloseChannels: opt(
                        pendingChannels,
                        'waitingCloseChannels',
                        'waiting_close_channels',
                    ),
                },
                info,
            },
        }

        return reading
    }
}

/**
 * Channel + Wallet + Limbo — the sheet's "Total node balance".
 *
 * ── Why in-flight HTLCs are deliberately NOT added ───────────────────────────
 *
 * Tempting, because a payment in flight has left `local_balance` and the node
 * looks briefly poorer. But the reconciliation identity already covers both
 * directions, and adding them would double-count:
 *
 *   Outgoing (a melt paying a Lightning invoice) — `local_balance` drops when the
 *   HTLC locks, and CDK marks the proofs PENDING at essentially the same moment.
 *   `+ Proofs pending` cancels the drop on the liability side, so the identity
 *   already holds. Adding an asset-side term too would compensate twice.
 *
 *   Incoming (a mint quote being paid) — while the HTLC is in flight the value is
 *   in neither `local_balance` nor the mint's books, so nothing has moved. On
 *   settlement, reserves and `unclaimed` rise together and cancel. Recognising it
 *   early would manufacture transient drift that does not exist today.
 *
 * Note also that lnd splits pending HTLCs by direction: `unsettled_local_balance`
 * is INCOMING value; an outgoing melt sits in `unsettled_remote_balance`. So
 * local unsettled does not even contain the case it would most plausibly be
 * reached for.
 *
 * ── The one case the above misses, and where it IS added ─────────────────────
 *
 * A FORWARD is neither of those two. Both legs are open at the same time —
 * incoming on one channel, outgoing on another — so it is not a melt whose
 * liability `+ Proofs pending` covers, and not an inbound payment being
 * recognised early. It is the node carrying someone else's value for a moment,
 * and it dominates this series: an outgoing HTLC is open on 37.7% of ticks.
 *
 * `min(unsettledLocal, unsettledRemote)` isolates exactly that matched portion,
 * and reconciliation.ts adds it to reserves as `inflightForwarding`. It is added
 * THERE rather than here so that this function stays what the sheet calls
 * "Total node balance" and the transit term is visible as its own column and its
 * own line on the dashboard.
 *
 * Adding the full figure in either direction is still wrong, and measured so:
 * full `unsettledRemote` double counts every melt and made false firings worse,
 * and `unsettledLocal` reaches 8,411,763 sat on this node, recognising inbound
 * value before `unclaimed` books the debt.
 *
 * Both fields are still captured on every snapshot (SPEC §3.5, store raw) and
 * shown in the dashboard's reserves drill-down — visible for diagnosis, excluded
 * from the arithmetic.
 */
export function totalNodeBalance(r: LndReading): bigint {
    return r.channelLocal + r.onchainTotal + r.limbo
}

/**
 * LND's view of one outgoing payment, for the stuck-melt rules.
 *
 * NOT_FOUND and UNAVAILABLE are kept apart deliberately: the first is an answer
 * ("LND never started this payment"), the second is the absence of one, and
 * reading an LND outage as NOT_FOUND would raise a CRITICAL for every open melt.
 */
export type OutgoingPaymentStatus =
    | { status: 'IN_FLIGHT' | 'SUCCEEDED' | 'NOT_FOUND' | 'UNAVAILABLE' }
    | { status: 'FAILED'; reason: string }

const GRPC_NOT_FOUND = 5

/**
 * Current state of an outgoing payment. Read-only (offchain:read).
 *
 * TrackPaymentV2 sends the current state as its first update and then keeps
 * streaming for as long as the payment is in flight — which can be days — so the
 * stream is cancelled after that first update rather than awaited.
 */
export function lookupOutgoingPayment(paymentHash: string, timeoutMs = 5_000): Promise<OutgoingPaymentStatus> {
    return new Promise((resolve) => {
        let done = false
        const finish = (s: OutgoingPaymentStatus) => {
            if (done) return
            done = true
            clearTimeout(timer)
            stream.cancel()
            resolve(s)
        }

        const stream = getLndClient().router.trackPaymentV2({
            paymentHash: Buffer.from(paymentHash, 'hex'),
            noInflightUpdates: false,
        })
        const timer = setTimeout(() => finish({ status: 'UNAVAILABLE' }), timeoutMs)

        stream.on('data', (p: any) => {
            switch (String(p.status)) {
                case 'SUCCEEDED':
                    return finish({ status: 'SUCCEEDED' })
                case 'FAILED':
                    return finish({ status: 'FAILED', reason: String(p.failureReason) })
                default: // IN_FLIGHT, INITIATED
                    return finish({ status: 'IN_FLIGHT' })
            }
        })
        stream.on('error', (e: any) => {
            finish({ status: e?.code === GRPC_NOT_FOUND ? 'NOT_FOUND' : 'UNAVAILABLE' })
        })
    })
}
