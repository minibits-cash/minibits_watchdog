-- Decompose a reserves movement into the pools that actually moved.
--
-- Runs against the WATCHDOG's database, not the mint's:
--     yarn --cwd backend sql ../scripts/verify-reserves-change.sql DATABASE_URL
--
-- Cheap: two tables, one row per tick, no joins into cdk_mint.
--
-- `Δ Reserves` on the dashboard is a sum over five independent pools, so the
-- total says that value moved and nothing about where from. This prints each
-- pool per tick beside its step, which turns "reserves fell 18,775" into a
-- statement about one column.
--
-- What each step means:
--
--   d_chan_local       Lightning paid out or received. Read against d_chan_remote:
--                      equal and opposite is a payment across the channel; local
--                      falling alone is value leaving the node.
--   d_unsettled_out    An OUTGOING HTLC in flight. lnd puts outgoing in
--                      unsettledRemote, not unsettledLocal — so this, not
--                      d_unsettled_in, is the one a melt shows up in.
--   d_lnd_onchain      LND's own wallet. A move to the mint's BDK wallet shows as
--                      a fall here and a rise in d_mint_onchain, netting zero.
--   d_limbo            A force close. Value is not lost, it is timelocked.
--   d_mint_onchain     The BDK wallet. Falls on an on-chain melt by payout PLUS
--                      the miner fee, while the ledger falls by the payout only.
--
-- d_unsettled_out is the one to read first on a short window. An outgoing HTLC
-- leaves channelLocal the moment it locks and does not arrive anywhere reserves
-- counts, so reserves dip for as long as it is open and recover when it settles
-- or fails. totalNodeBalance() excludes it deliberately — see the comment there —
-- on the grounds that `+ Proofs pending` cancels the dip on the liability side.
-- That cancellation only holds if the HTLC is still OPEN when the tick samples.
-- A payment that locks and settles inside one interval moves channelLocal twice
-- and proofsPending never, which is what a two-observation card renders as a
-- large unexplained swing that reverses on the next tick.
SELECT
    o."observedAt",
    (l."channelLocal"     - LAG(l."channelLocal")     OVER w) / 1000 AS d_chan_local,
    (l."channelRemote"    - LAG(l."channelRemote")    OVER w) / 1000 AS d_chan_remote,
    (l."channelUnsettledLocal"  - LAG(l."channelUnsettledLocal")  OVER w) / 1000 AS d_unsettled_in,
    (l."channelUnsettledRemote" - LAG(l."channelUnsettledRemote") OVER w) / 1000 AS d_unsettled_out,
    (l."onchainTotal"     - LAG(l."onchainTotal")     OVER w) / 1000 AS d_lnd_onchain,
    (l."limbo"            - LAG(l."limbo")            OVER w) / 1000 AS d_limbo,
    (r."mintOnchain"      - LAG(r."mintOnchain")      OVER w) / 1000 AS d_mint_onchain,
    (r."totalNodeBalance" + r."coldStorage" + r."mintOnchain"
        - LAG(r."totalNodeBalance" + r."coldStorage" + r."mintOnchain") OVER w) / 1000
        AS d_reserves,
    (r."mintBalance"      - LAG(r."mintBalance")      OVER w) / 1000 AS d_ecash,
    (r."proofsPending"    - LAG(r."proofsPending")    OVER w) / 1000 AS d_proofs_pending,
    (r."unclaimed"        - LAG(r."unclaimed")        OVER w) / 1000 AS d_unclaimed,
    r."remainingDelta"    / 1000 AS remaining_delta,
    l."channelUnsettledRemote" / 1000 AS unsettled_out_level
FROM "Reconciliation" r
JOIN "Observation" o ON o.id = r."observationId"
LEFT JOIN "LndSnapshot" l ON l."observationId" = o.id
WHERE o."observedAt" >= now() - interval '2 hours'
WINDOW w AS (ORDER BY r.id)
ORDER BY r.id ASC;
