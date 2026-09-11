-- Why a reserve_drift alert fired: per-tick drift level, with the transients
-- that used to decide it made visible.
--
-- Runs against the WATCHDOG's database, not the mint's:
--     yarn --cwd backend sql ../scripts/verify-drift-window.sql DATABASE_URL
--
-- Cheap: two tables, one row per tick, no joins into cdk_mint.
--
-- Edit the interval at the bottom to bracket the firing. The alert context
-- carries `firstAt` and `lastAt` — the two observations the rule actually
-- compared — so bracket those, not the notification time.
--
-- ── What to read ────────────────────────────────────────────────────────────
--
--   drift_level      Own capital less every explained term. This is the series
--                    the rule differences; `Remaining delta` over any window is
--                    exactly drift_level(end) - drift_level(start). A level, so
--                    its absolute value means nothing — only its shape does.
--
--   excursion        drift_level minus the average of its two neighbours. A
--                    one-tick spike shows at full amplitude here; a genuine step
--                    shows at half and, unlike a spike, does not come back. This
--                    is the column that names a false positive.
--
--   proofs_pending   Rises when CDK marks a melt's input proofs PENDING. It does
--                    so BEFORE lnd locks the HTLC, so a tick sampled in that gap
--                    reads own capital high by the whole proof amount with
--                    nothing yet moved on the asset side. Expect excursion and
--                    d_proofs_pending to move together and positively.
--
--   unsettled_out    An outgoing HTLC in flight. If excursion is NEGATIVE and
--                    this is elevated with proofs_pending flat, the HTLC has no
--                    proofs behind it — a forward, a rebalance, an operator
--                    payment. It left channelLocal and arrived nowhere reserves
--                    counts, and nothing cancels it. See verify-reserves-change.sql.
--
-- Either signature is noise the rule now rejects: endpoints are the median row
-- of the first and last `endpointMinutes` of the window, so a transient has to
-- hold for over half an hour at an endpoint to move the result at all.
--
-- A real drain looks different: excursion near zero throughout, drift_level
-- stepping down and staying down.
WITH lvl AS (
    SELECT o."observedAt",
           r."ownCapital"
             - r.unclaimed
             - r."depositsAwaitingCredit"
             - r."dustReceived"
             - r."coldStorage"
             - r."provablyUnspendable"
             - r."mintFeesCollected"            AS level,
           r."ownCapital"                       AS own_capital,
           r."proofsPending"                    AS proofs_pending,
           l."channelUnsettledRemote"           AS unsettled_out,
           r.id                                 AS id
    FROM "Reconciliation" r
    JOIN "Observation" o ON o.id = r."observationId"
    LEFT JOIN "LndSnapshot" l ON l."observationId" = o.id
    WHERE o."observedAt" >= now() - interval '48 hours'
)
SELECT "observedAt",
       own_capital / 1000                                           AS own_capital,
       level / 1000                                                 AS drift_level,
       (level - (LAG(level) OVER w + LEAD(level) OVER w) / 2) / 1000 AS excursion,
       proofs_pending / 1000                                        AS proofs_pending,
       (proofs_pending - LAG(proofs_pending) OVER w) / 1000         AS d_proofs_pending,
       unsettled_out / 1000                                         AS unsettled_out
FROM lvl
WINDOW w AS (ORDER BY id)
ORDER BY id ASC;
