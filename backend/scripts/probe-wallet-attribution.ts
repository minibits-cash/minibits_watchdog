/**
 * Does CDK's own attribution agree with what bitcoind told us?
 *
 * CDK v0.17.6 put `quote_id` on each non-change wallet transaction output. If it
 * is populated and it agrees with the classifications already in MintWalletTx,
 * the entire bitcoind integration can go: attribution stops being an inference
 * over chain data and becomes a field read from the system that issued the
 * quote.
 *
 * This decides that, rather than assuming it. Three things it can find, and only
 * the first justifies the removal:
 *
 *   AGREE      CDK names the same quote the chain path did.
 *   DISAGREE   CDK names a different quote. Do not remove anything — one of the
 *              two sources is wrong about a liability, which is a finding in its
 *              own right.
 *   NO DATA    `outputs` is empty. Either the mint predates v0.17.6, or the
 *              vendored proto is stale, or CDK does not populate it for that
 *              transaction. Indistinguishable from here, which is exactly why
 *              this must not be read as "no quote".
 *
 * Pay attention to the OLDEST rows. bitcoind cannot classify below the prune
 * horizon, so those are where the chain path was going to fail anyway and where
 * CDK having the answer is worth the most.
 *
 * Read-only: reads the wallet over gRPC and MintWalletTx locally. Writes nothing.
 *
 *   yarn probe:wallet-attribution
 */
import 'dotenv/config'
import { config } from '../src/config'
import { listAllWalletTransactions, closeMintRpcClient } from '../src/sources/mint/mintRpcClient'
import prisma from '../src/utils/prismaClient'
import { getMintPool, closeMintPool } from '../src/sources/mint/mintClient'
import { QUOTES_EXISTING } from '../src/sources/mint/mintQueries'
import { formatSat } from '../src/utils/money'

if (!config.mintRpc.enabled) {
    console.error('\nMINT_RPC_HOST is not set, so there is nothing to probe.\n')
    process.exit(1)
}

async function main() {
    const txs = await listAllWalletTransactions()
    const cached = await prisma.mintWalletTx.findMany()
    const byTxid = new Map(cached.map((c) => [c.txid, c]))

    // The BDK wallet keeps its own address-to-quote metadata, so a quote deleted
    // from mint_quote still comes back on the output. Trusting the id alone would
    // silently undo an operator correction and re-book the deposit as owed.
    const claimed = [...new Set(txs.flatMap((t) => t.outputs.map((o) => o.quoteId)))].filter(
        (q): q is string => q !== null,
    )
    const existing = new Set(
        claimed.length > 0
            ? ((await getMintPool().query(QUOTES_EXISTING, [claimed])).rows as any[]).map((r) =>
                  String(r.id),
              )
            : [],
    )

    let agree = 0
    let disagree = 0
    let noData = 0
    let newlyAnswerable = 0
    let dust = 0
    let stale = 0

    console.log(
        `\n${txs.length} wallet transactions, ${cached.length} cached locally\n\n` +
            'txid         received      CDK quote_id                          watchdog             verdict',
    )
    console.log('-'.repeat(108))

    // Oldest first: the prune-horizon end of the history is the interesting one.
    for (const tx of [...txs].reverse()) {
        const local = byTxid.get(tx.txid)
        const funded = tx.outputs.filter((o) => o.quoteId !== null)
        const cdkQuote = funded.length > 0 ? funded[0].quoteId : null

        // Only inbound transactions carry an attribution question. An outgoing
        // one is the mint spending its own funds.
        if (tx.sentMsat !== 0n) continue

        const localClass = local?.classification ?? 'not cached'
        const localQuote = local?.quoteId ?? null

        const quoteGone = cdkQuote !== null && !existing.has(cdkQuote)

        let verdict: string
        if (tx.outputs.length === 0) {
            verdict = 'NO DATA'
            noData++
        } else if (localClass === 'DUST') {
            // Dust is classified by AMOUNT and attribution is orthogonal to it.
            // CDK naming a quote here is not a conflict — it means a real user
            // paid their own quote below the mint minimum, which CDK refuses per
            // receive. The deposit is attributable and still uncreditable.
            verdict = cdkQuote ? 'DUST · attributable' : 'DUST · no quote'
            dust++
        } else if (quoteGone) {
            // CDK names a quote the mint no longer has. The watchdog is right and
            // CDK's wallet metadata is stale.
            verdict = `STALE QUOTE (local ${localClass})`
            stale++
        } else if (localClass === 'PENDING' || localClass === 'not cached') {
            verdict = cdkQuote ? 'NEW → quote' : 'NEW → unattributed'
            newlyAnswerable++
        } else if (cdkQuote === localQuote) {
            verdict = 'AGREE'
            agree++
        } else {
            verdict = `DISAGREE (local ${localClass} ${localQuote ?? '-'})`
            disagree++
        }

        console.log(
            [
                tx.txid.slice(0, 12),
                formatSat(tx.receivedMsat).padStart(12),
                (cdkQuote ?? '—').padEnd(38),
                localClass.padEnd(20),
                verdict,
            ].join(' '),
        )
    }

    console.log('-'.repeat(108))
    console.log(
        `\n  agree ${agree}   disagree ${disagree}   stale quote ${stale}   ` +
            `dust ${dust}   no data ${noData}   newly answerable ${newlyAnswerable}\n`,
    )

    if (stale > 0) {
        console.log(
            `${stale} transaction(s) carry a quote id the mint no longer has. Attribution\n` +
                'must check the quote still exists, or an operator correction gets undone\n' +
                'and the deposit is re-booked as owed. Not a blocker; a required check.\n',
        )
    }

    if (disagree > 0) {
        console.log(
            'DISAGREE rows mean CDK and the chain name different quotes for the same\n' +
                'deposit. Investigate before removing anything — one of them is wrong\n' +
                'about who is owed.\n',
        )
    } else if (noData > 0) {
        console.log(
            'Some transactions carry no outputs. Confirm the mint is on v0.17.6 and the\n' +
                'vendored proto is current before treating an empty list as "no quote".\n',
        )
    } else {
        console.log('CDK answers every attribution the chain path answers. Safe to drop bitcoind.\n')
    }
}

main()
    .catch((e) => {
        console.error(e)
        process.exitCode = 1
    })
    .finally(async () => {
        closeMintRpcClient()
        await closeMintPool()
        await prisma.$disconnect()
    })
