import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { config } from '../../config'
import { satToMsat } from '../../utils/money'
import { log } from '../../services/logService'

/**
 * Client for CDK's mint management gRPC endpoint — read methods only.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 *
 * The mint's on-chain reserves were previously inferred from CDK's own ledger
 * (paid on-chain mint quotes, less booked melt payouts, less broadcast melts).
 * That figure audits the mint's books against themselves: it moves only when
 * CDK writes a row, so coins leaving the BDK wallet by any route CDK did not
 * book are invisible to it — an operator sweep, an unbooked fee, a CDK bug.
 * Undeclared outflow is the single thing this tool exists to catch, so an
 * asset figure that cannot express one is a blind spot rather than a
 * conservative estimate.
 *
 * `WalletService.GetBalance` reads the wallet itself, which closes that gap.
 * The ledger figure is still collected, and its divergence from the wallet is
 * now a signal in its own right (see `mint_wallet_ledger_divergence`).
 *
 * ── Scope ────────────────────────────────────────────────────────────────────
 *
 * The endpoint also serves CDK's write-capable management service — rotating
 * keysets, editing mint metadata — and gRPC has no per-method credential to
 * scope that away, so this cannot be the equivalent of LND's readonly.macaroon.
 * What it can be is a client that does not know how: only the read-only
 * `WalletService` is vendored in proto/cdk-mint-wallet.proto, so no management
 * method has a stub here to call by accident. The real boundary is network
 * reach — keep the listener on loopback.
 */

export interface MintWalletBalance {
    /** All amounts msat, normalised at this edge like every other source. */
    confirmed: bigint
    trustedPending: bigint
    untrustedPending: bigint
    immature: bigint
    /** confirmed + trustedPending. The reserve figure — see reconciliation.ts. */
    trustedSpendable: bigint
    total: bigint
    network: string
    /** The wallet's own chain tip. Cross-checked against LND's, which is independent. */
    syncedHeight: number
}

/**
 * The vendored proto has to be found at runtime, and "runtime" is two different
 * layouts: ts-node-dev executing src/, and a single esbuild bundle at dist/.
 * Both resolve relative to this module, so neither depends on the working
 * directory; cwd is kept only as a last resort for an unusual launcher.
 */
function resolveProtoPath(): string {
    const candidates = [
        // esbuild bundle: dist/index.js → backend/proto
        fileURLToPath(new URL('../proto/cdk-mint-wallet.proto', import.meta.url)),
        // ts-node-dev: src/sources/mint/ → backend/proto
        fileURLToPath(new URL('../../../proto/cdk-mint-wallet.proto', import.meta.url)),
        path.join(process.cwd(), 'proto', 'cdk-mint-wallet.proto'),
    ]

    for (const c of candidates) {
        if (fs.existsSync(c)) return c
    }

    throw new Error(
        `Cannot find cdk-mint-wallet.proto. Looked in:\n  ${candidates.join('\n  ')}\n` +
            `It ships in the repo at backend/proto/ — a deploy that copies only dist/ will miss it.`,
    )
}

interface RawBalance {
    confirmed_sat: string
    trusted_pending_sat: string
    untrusted_pending_sat: string
    immature_sat: string
    trusted_spendable_sat: string
    total_sat: string
    network: string
    synced_height: number
}

interface RawTxOutput {
    vout?: number
    address?: string
    amount_sat?: string
    quote_id?: string
}

interface RawTxInput {
    txid?: string
    vout?: number
    amount_sat?: string
    address?: string
}

interface RawTx {
    txid: string
    received_sat: string
    sent_sat: string
    fee_sat?: string
    balance_delta_sat: string
    confirmation_height?: number
    confirmation_time?: string
    first_seen?: string
    outputs?: RawTxOutput[]
    inputs?: RawTxInput[]
}

interface RawTxList {
    transactions: RawTx[]
    total: string
}

interface RawAddress {
    address: string
    keychain: string
    derivation_index: number
    used: boolean
    balance_sat: string
    confirmed_balance_sat: string
}

interface RawAddressList {
    addresses: RawAddress[]
    total: string
}

/** Minimal shape of the generated stub — only the methods we actually call. */
interface WalletServiceClient extends grpc.Client {
    GetBalance(
        req: Record<string, never>,
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        cb: (err: grpc.ServiceError | null, res?: RawBalance) => void,
    ): void
    ListTransactions(
        req: { limit: number; offset: number },
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        cb: (err: grpc.ServiceError | null, res?: RawTxList) => void,
    ): void
    ListAddresses(
        req: { limit: number; offset: number },
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        cb: (err: grpc.ServiceError | null, res?: RawAddressList) => void,
    ): void
}

/**
 * cdk-mintd rejects any request without `x-cdk-protocol-version`, and compares
 * it by EXACT STRING — not semver, so "1.0.0" and "1.0" are both wrong if the
 * server says otherwise, and a patch bump on CDK's side breaks the call outright
 * (`FAILED_PRECONDITION: Protocol version mismatch: server=…, client=…`).
 *
 * Overridable by env precisely because of that. The server's error names the
 * version it wants, so an operator can read it out of the alert and set
 * MINT_RPC_PROTOCOL_VERSION without waiting on a watchdog release — which
 * matters when the alternative is reserve monitoring staying dark.
 */
function callMetadata(): grpc.Metadata {
    const md = new grpc.Metadata()
    md.set('x-cdk-protocol-version', config.mintRpc.protocolVersion)
    return md
}

let client: WalletServiceClient | undefined

function getClient(): WalletServiceClient {
    if (client) return client

    const definition = protoLoader.loadSync(resolveProtoPath(), {
        // uint64 as String, not Number: sat totals are safe in a double today,
        // but this is the file where a silent precision loss would be least
        // noticed and most expensive. BigInt conversion happens below.
        longs: String,
        // Keep the proto's snake_case field names rather than camelCasing them,
        // so the TypeScript shape above can be diffed against the .proto line by
        // line without a mental transform.
        keepCase: true,
        // proto3 omits zero-valued fields on the wire. Without defaults an empty
        // wallet returns `undefined` for every balance, which BigInt() would
        // reject — a zero balance is a legitimate reading, not an error.
        defaults: true,
        enums: String,
        oneofs: true,
    })

    const pkg = grpc.loadPackageDefinition(definition) as any
    const Ctor = pkg?.cdk_mint_wallet_v1?.WalletService

    if (typeof Ctor !== 'function') {
        throw new Error(
            'cdk_mint_wallet_v1.WalletService is not in the loaded proto — the vendored ' +
                'proto/cdk-mint-wallet.proto has drifted from CDK.',
        )
    }

    const target = `${config.mintRpc.host}:${config.mintRpc.port}`

    client = new Ctor(target, buildCredentials()) as WalletServiceClient

    log.info('[mintRpc] client created', {
        target,
        tls: config.mintRpc.tlsCaPath ? 'mutual' : 'insecure',
    })

    return client
}

function buildCredentials(): grpc.ChannelCredentials {
    if (!config.mintRpc.tlsCaPath) {
        // Deliberate, and validated in config.ts as an all-or-nothing choice.
        // cdk-mintd's own default is `allow_insecure` on loopback; when the
        // watchdog reaches it through an SSH tunnel the transport is already
        // authenticated and encrypted by ssh.
        return grpc.credentials.createInsecure()
    }

    const read = (label: string, p: string): Buffer => {
        try {
            return fs.readFileSync(p)
        } catch (e: any) {
            throw new Error(`Cannot read mint RPC ${label} at ${p}: ${String(e?.message ?? e)}`)
        }
    }

    return grpc.credentials.createSsl(
        read('CA certificate', config.mintRpc.tlsCaPath),
        read('client key', config.mintRpc.tlsClientKeyPath),
        read('client certificate', config.mintRpc.tlsClientCertPath),
    )
}

/**
 * Read the BDK wallet balance.
 *
 * Throws on any failure rather than returning a zero or a stale value: a wrong
 * reserve figure is worse than a missing one, because the missing one is
 * visible. The caller records the absence and reconciliation declines to
 * compute a row from it — see mintSource.ts.
 */
export async function readWalletBalance(): Promise<MintWalletBalance> {
    const c = getClient()
    const deadline = new Date(Date.now() + config.mintRpc.timeoutMs)

    const res = await new Promise<RawBalance>((resolve, reject) => {
        c.GetBalance({}, callMetadata(), { deadline }, (err, value) => {
            if (err) {
                reject(new Error(`${err.code ? `${grpc.status[err.code]}: ` : ''}${err.message}`))
                return
            }
            if (!value) {
                reject(new Error('GetBalance returned no value'))
                return
            }
            resolve(value)
        })
    })

    return {
        confirmed: satToMsat(res.confirmed_sat),
        trustedPending: satToMsat(res.trusted_pending_sat),
        untrustedPending: satToMsat(res.untrusted_pending_sat),
        immature: satToMsat(res.immature_sat),
        trustedSpendable: satToMsat(res.trusted_spendable_sat),
        total: satToMsat(res.total_sat),
        network: String(res.network ?? ''),
        syncedHeight: Number(res.synced_height ?? 0),
    }
}

/**
 * One non-change output, as the wallet sees it.
 *
 * `quoteId` is the field that matters: CDK states, per output, which mint quote
 * the payment belongs to. That is the whole question the bitcoind path exists to
 * answer, answered by the system that actually knows — and answered for outputs
 * whose funding block is long since pruned.
 */
export interface WalletTxOutput {
    vout: number
    address: string
    amountMsat: bigint
    /** Null when the output funds no quote — operator liquidity, or change. */
    quoteId: string | null
}

/** One spent outpoint. `address` is present only when the input was ours. */
export interface WalletTxInput {
    txid: string
    vout: number
    amountMsat: bigint | null
    address: string | null
}

export interface MintWalletTx {
    txid: string
    /** msat, like every other amount once past this edge. */
    receivedMsat: bigint
    sentMsat: bigint
    balanceDeltaMsat: bigint
    confirmationHeight: number | null
    confirmationTime: number | null
    /**
     * CDK v0.17.6 and later. EMPTY IS AMBIGUOUS on an older mint: proto3 drops
     * unknown fields silently, so a mint that predates these fields is
     * indistinguishable from a transaction that genuinely has no non-change
     * outputs. Anything deciding a liability on this must check the mint version
     * or keep a fallback, never read empty as "no quote".
     */
    outputs: WalletTxOutput[]
    inputs: WalletTxInput[]
}

/** cdk-mintd rejects anything larger with INVALID_ARGUMENT. */
export const WALLET_TX_MAX_PAGE = 100

export interface WalletTxPage {
    transactions: MintWalletTx[]
    /** Transactions the wallet holds in total, before pagination. */
    total: number
}

/**
 * One page of wallet transactions, newest first.
 *
 * The default page is deliberately modest. In steady state this is polled every
 * tick only to notice NEW transactions — everything already seen is cached in
 * MintWalletTx — so a page needs to cover the busiest plausible interval between
 * ticks, not the wallet's history.
 *
 * Rebuilding that history from empty is a different job; see
 * listAllWalletTransactions().
 */
export async function listWalletTransactionPage(
    limit = 50,
    offset = 0,
): Promise<WalletTxPage> {
    const c = getClient()
    const deadline = new Date(Date.now() + config.mintRpc.timeoutMs)

    const res = await new Promise<RawTxList>((resolve, reject) => {
        c.ListTransactions({ limit: Math.min(limit, WALLET_TX_MAX_PAGE), offset }, callMetadata(), { deadline }, (err, value) => {
            if (err) {
                reject(new Error(`${err.code ? `${grpc.status[err.code]}: ` : ''}${err.message}`))
                return
            }
            if (!value) {
                reject(new Error('ListTransactions returned no value'))
                return
            }
            resolve(value)
        })
    })

    return {
        transactions: (res.transactions ?? []).map((t) => ({
            txid: String(t.txid),
            receivedMsat: satToMsat(t.received_sat),
            sentMsat: satToMsat(t.sent_sat),
            // Signed, so it cannot go through satToMsat's unsigned assumptions
            // unexamined — an outgoing transaction's delta is negative.
            balanceDeltaMsat: BigInt(t.balance_delta_sat ?? 0) * 1000n,
            confirmationHeight: t.confirmation_height ? Number(t.confirmation_height) : null,
            confirmationTime: t.confirmation_time ? Number(t.confirmation_time) : null,
            // `?? null` rather than `?? ''`: an absent quote_id is the signal
            // that an output funds no quote, and an empty string would compare
            // equal to a real id in the wrong hands.
            outputs: (t.outputs ?? []).map((o) => ({
                vout: Number(o.vout ?? 0),
                address: String(o.address ?? ''),
                amountMsat: satToMsat(o.amount_sat ?? '0'),
                quoteId: o.quote_id ? String(o.quote_id) : null,
            })),
            inputs: (t.inputs ?? []).map((i) => ({
                txid: String(i.txid ?? ''),
                vout: Number(i.vout ?? 0),
                amountMsat: i.amount_sat === undefined ? null : satToMsat(i.amount_sat),
                address: i.address ? String(i.address) : null,
            })),
        })),
        total: Number(res.total ?? 0),
    }
}

/**
 * The wallet's entire transaction history, newest first.
 *
 * For rebuilding the cache from empty. The watchdog is meant to be a derived
 * store, not a system of record — anything it holds should be reconstructible
 * from the mint, the wallet and the chain — and a single fixed-size page quietly
 * breaks that: a wallet with more transactions than one page would come back
 * permanently missing its oldest, and an uncredited deposit among them would be
 * lost from the liability side with nothing to indicate it.
 *
 * Bounded rather than unbounded: `maxPages` caps the work at a wallet far larger
 * than a mint reserve wallet plausibly gets, and stopping short is logged rather
 * than silent.
 */
export async function listAllWalletTransactions(
    pageSize = WALLET_TX_MAX_PAGE,
    maxPages = 50,
): Promise<MintWalletTx[]> {
    const out: MintWalletTx[] = []

    for (let page = 0; page < maxPages; page++) {
        const { transactions, total } = await listWalletTransactionPage(pageSize, page * pageSize)
        out.push(...transactions)

        // Short page means the end; the total check covers a wallet that grew
        // between pages, where a full last page is not proof there is more.
        if (transactions.length < pageSize) return out
        if (out.length >= total) return out
    }

    log.warn('[mintRpc] transaction history hit the page cap', { collected: out.length })
    return out
}

export function closeMintRpcClient(): void {
    if (client) {
        client.close()
        client = undefined
    }
}

export interface WalletAddress {
    address: string
    keychain: string
    derivationIndex: number
    /** Has any wallet transaction touched it. Reuse is a privacy loss, not an error. */
    used: boolean
    balanceMsat: bigint
    confirmedBalanceMsat: bigint
}

/**
 * Every address the wallet has revealed, in derivation order.
 *
 * Used by scripts/check-funding-address.ts to answer the question that matters
 * before the operator sends liquidity to the mint: does this address really
 * belong to the mint's wallet? A typo is an unrecoverable loss, and CDK's own
 * tooling will not tell you.
 *
 * Paginated because the answer must be complete — a partial list would turn
 * "not found" into a false alarm, or worse, hide a collision.
 */
export async function listWalletAddresses(pageSize = 500, maxPages = 40): Promise<WalletAddress[]> {
    const c = getClient()
    const out: WalletAddress[] = []

    for (let page = 0; page < maxPages; page++) {
        const deadline = new Date(Date.now() + config.mintRpc.timeoutMs)
        const res = await new Promise<RawAddressList>((resolve, reject) => {
            c.ListAddresses(
                { limit: pageSize, offset: page * pageSize },
                callMetadata(),
                { deadline },
                (err, value) => {
                    if (err) {
                        reject(new Error(`${err.code ? `${grpc.status[err.code]}: ` : ''}${err.message}`))
                        return
                    }
                    if (!value) {
                        reject(new Error('ListAddresses returned no value'))
                        return
                    }
                    resolve(value)
                },
            )
        })

        const batch = res.addresses ?? []
        for (const a of batch) {
            out.push({
                address: a.address,
                keychain: String(a.keychain ?? ''),
                derivationIndex: Number(a.derivation_index ?? 0),
                used: Boolean(a.used),
                balanceMsat: satToMsat(a.balance_sat),
                confirmedBalanceMsat: satToMsat(a.confirmed_balance_sat),
            })
        }

        if (batch.length < pageSize) return out
        if (out.length >= Number(res.total ?? 0)) return out
    }

    log.warn('[mintRpc] address listing hit the page cap', { collected: out.length })
    return out
}
