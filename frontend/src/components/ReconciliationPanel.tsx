import { useState, ReactNode } from 'react'
import { formatSat } from '@/lib/format'
import type { LndSnapshot, MintSnapshot, Reconciliation } from '@/lib/types'

/**
 * The reconciliation identity, term by term, with drill-downs.
 *
 * An equation rather than a chart on purpose: this is an accounting identity,
 * not a magnitude comparison. A waterfall would dress up arithmetic as a trend.
 *
 * This is the view that makes an alert diagnosable — it shows WHICH term moved,
 * which is the first question after "reserve drift" fires, and the drill-downs
 * answer the second: which component of that term.
 */
export function ReconciliationPanel({
  r,
  lnd,
  mint,
}: {
  r: Reconciliation | null
  lnd: LndSnapshot | null
  mint: MintSnapshot | null
}) {
  if (!r) {
    return (
      <Card>
        <h2 className="mb-1 text-sm font-semibold" style={{ color: 'var(--viz-ink)' }}>
          Reconciliation
        </h2>
        <p className="text-sm" style={{ color: 'var(--viz-ink-2)' }}>
          No reconciliation yet — it needs both LND and the mint to succeed in the same tick.
        </p>
      </Card>
    )
  }

  const reserves =
    BigInt(r.totalNodeBalance) +
    BigInt(r.inflightForwarding) +
    BigInt(r.coldStorage) +
    BigInt(r.mintOnchain)
  const crossCheck = ledgerCrossCheck(r)

  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold" style={{ color: 'var(--viz-ink)' }}>
        Reconciliation ({r.unit})
      </h2>

      <dl className="text-sm">
        <Term
          sign=""
          label="Reserves"
          value={reserves.toString()}
          drill={
            lnd ? (
              <>
                <SubRow label="LND channel local" value={lnd.channelLocal} />
                {/*
                  HTLCs in flight, partitioned three ways so that no sat appears
                  twice and none of the three is a part of another. They are
                  SIBLINGS: an unpaired outgoing leg has nothing to do with
                  forwarding, and indenting it under the forwarding row said
                  otherwise.
                  Only the paired one is a term of the total; the other two are
                  excluded, for reasons that are not the same reason.
                */}
                <SubRow
                  label="In-flight forwarding"
                  value={r.inflightForwarding}
                  note="both legs open — value in transit"
                />
                <SubRow
                  label="In-flight inbound"
                  value={(
                    BigInt(lnd.channelUnsettledLocal) - BigInt(r.inflightForwarding)
                  ).toString()}
                  muted
                  note="incoming leg only; excluded until unclaimed books the liability"
                />
                <SubRow
                  label="In-flight outbound"
                  value={(
                    BigInt(lnd.channelUnsettledRemote) - BigInt(r.inflightForwarding)
                  ).toString()}
                  muted
                  note="outgoing leg only; excluded — a melt's is offset by Proofs pending"
                />
                <SubRow label="LND on-chain confirmed" value={lnd.onchainConfirmed} />
                <SubRow label="LND on-chain unconfirmed" value={lnd.onchainUnconfirmed} />
                <SubRow
                  label="LND on-chain anchor reserve"
                  value={lnd.onchainReservedAnchor}
                  muted
                  note="already inside LND on-chain confirmed"
                />
                <SubRow label="LND limbo (force-closing)" value={lnd.limbo} />
                <SubRow
                  label="Cold storage (declared)"
                  value={r.coldStorage}
                  note="declared via COLD_STORAGE_RESERVES"
                />
                {/*
                  Two possible bases with very different standing, so the label
                  says which one produced the number rather than leaving the
                  reader to assume the better of the two.
                */}
                <SubRow
                  label={
                    r.mintOnchainBasis === 'WALLET'
                      ? 'Mint on-chain wallet (BDK, measured)'
                      : 'Mint on-chain wallet (BDK, ledger estimate)'
                  }
                  value={r.mintOnchain}
                  note={
                    r.mintOnchainBasis === 'WALLET'
                      ? `confirmed + own unconfirmed change${
                          mint?.walletSyncedHeight ? ` · synced to ${mint.walletSyncedHeight}` : ''
                        }`
                      : `${mint?.onchainQuotes ?? 0} quotes · inferred from CDK's books`
                  }
                />

                {r.mintOnchainBasis === 'WALLET' ? (
                  <>
                    {/*
                      Present but excluded, and worth showing precisely because
                      of that: it is real inbound value, so a reader comparing
                      this panel against `cdk-mint-cli get-wallet-balance` would
                      otherwise find an unexplained shortfall.
                    */}
                    {mint?.walletUntrustedPending &&
                    BigInt(mint.walletUntrustedPending) > 0n ? (
                      <SubRow
                        label="↳ plus untrusted pending (inbound)"
                        value={mint.walletUntrustedPending}
                        muted
                        note="unconfirmed and reversible · EXCLUDED — no mint quote credited yet"
                      />
                    ) : null}

                    {/*
                      The cross-check, shown muted because its LEVEL carries no
                      judgement — what the rule alerts on is the gap MOVING.

                      The note states the gap the way mint_wallet_ledger_divergence
                      computes it, with the explained components removed. Showing
                      the raw wallet-minus-ledger difference here instead put a
                      ten-million-sat figure on screen labelled "alertable when this
                      MOVES" while the rule was watching 665 — the panel and the
                      alert describing the same thing with numbers four orders of
                      magnitude apart.
                    */}
                    {mint?.onchainBalance ? (
                      <SubRow
                        label="↳ unexplained vs CDK ledger"
                        value={crossCheck.value}
                        muted
                        note={crossCheck.note}
                      />
                    ) : null}
                  </>
                ) : (
                  <>
                    {/*
                      Only meaningful on the LEDGER basis. The measured wallet
                      already reflects a broadcast spend, exactly as LND does, so
                      subtracting in-flight melts from it would double-count.
                    */}
                    {mint?.onchainInflight && BigInt(mint.onchainInflight) > 0n ? (
                      <SubRow
                        label="↳ less on-chain melts in flight"
                        value={mint.onchainInflight}
                        muted
                        note={`${mint.onchainInflightCount} broadcast, unsettled · already deducted above`}
                      />
                    ) : null}
                    {mint?.onchainInflightStale && BigInt(mint.onchainInflightStale) > 0n ? (
                      <SubRow
                        label="↳ stuck beyond trust window"
                        value={mint.onchainInflightStale}
                        note={`${mint.onchainInflightStaleCount} melt(s) · NOT deducted — figure may be overstated`}
                      />
                    ) : null}
                  </>
                )}
              </>
            ) : null
          }
        />

        {/*
          Not an arithmetic term — these sats ARE inside Reserves. The payment
          landed, so the mint holds them; what has not happened is the issuance of
          the ecash they were paid for. Shown as an encumbrance so it reads as
          "part of the above is spoken for" rather than as another line to add or
          subtract.

          Covers BOTH payment methods. The total is ledger-derived (the ledger
          tables have no payment_method column), while the on-chain share comes
          from mint_quote — so the Lightning figure is stated as the remainder
          rather than measured separately, and cannot disagree with the total.
        */}
        <OfWhich
          label="of which unclaimed"
          value={r.unclaimed}
          note={unclaimedSplit(
            r.unclaimed,
            mint?.unclaimedOnchain,
            mint?.depositsAwaitingCredit,
          )}
        />

        {/*
          The same liability as the line above, one step earlier: the deposit has
          confirmed in the wallet, so the mint holds the sats and owes ecash for
          them, but CDK has not written amount_paid yet.

          Shown separately rather than merged into `unclaimed` because that figure
          is a pure reading of the mint database and stays checkable against it.
          Without this term the asset is recognised before the debt, and a drift
          window starting inside the lag reads the difference as a shortfall.
        */}
        {mint?.depositsAwaitingCredit && BigInt(mint.depositsAwaitingCredit) > 0n ? (
          <OfWhich
            label="of which awaiting credit"
            value={mint.depositsAwaitingCredit}
            note={`${mint.depositsAwaitingCreditCount} on-chain deposit(s) confirmed, mint has not booked them yet`}
          />
        ) : null}

        {/*
          Deliberately NOT encumbrances: nothing claims these, so the mint owes
          ecash to nobody for them. They belong to own capital, which is why these
          lines are informational rather than deductions.

          Dust is separated from operator liquidity because the two differ in
          intent, not in accounting — sub-minimum deposits are uncreditable by
          CDK's own rule, and arrive from strangers rather than from the operator.

          Both are RECEIVED-TO-DATE, not a share of the balance above, and the
          labels say so. The underlying figures count every such deposit ever
          seen — an uncredited deposit is deliberately exempt from the activity
          window and never ages out — so once those coins are spent the total
          stays put. That is the right basis for the divergence rule, which needs
          cumulative arrivals, but under an "of which" heading it would eventually
          read as nonsense: after enough operator injections and melts the
          cumulative total can approach or exceed the wallet balance it appears
          to be a portion of.
        */}
        {mint?.depositsDust && BigInt(mint.depositsDust) > 0n ? (
          <OfWhich
            label="dust received to date (uncreditable)"
            value={mint.depositsDust}
            note={`${mint.depositsDustCount} deposit(s) below the mint minimum · increases own capital · cumulative`}
          />
        ) : null}
        {mint?.depositsUnattributed && BigInt(mint.depositsUnattributed) > 0n ? (
          <OfWhich
            label="liquidity sent to the mint's onchain wallet"
            value={mint.depositsUnattributed}
            note={`${mint.depositsUnattributedCount} deposit(s) with no mint quote · increases own capital · cumulative`}
          />
        ) : null}

        {/*
          The declared write-off lives in this bucket, not in Reserves.

          It is a carve-out of the liability — issued promises the mint will never
          have to settle — so it belongs beside the thing it reduces. Adding it to
          Reserves instead would inflate the figure the KPI tile and the
          reserves-vs-ecash chart both read, and whose CROSSING of the ecash line
          is the insolvency signal; an over-declaration would then shift that
          crossing and mask a real shortfall.

          The headline value stays the raw `issued − redeemed` from the mint
          database, so it remains checkable against it. The write-off is shown one
          level down, and reaches own capital as its own term.
        */}
        <Term
          sign="−"
          label="Ecash issued"
          value={r.mintBalance}
          hint="issued − redeemed"
          drill={
            mint?.keysetBreakdown?.length || BigInt(r.provablyUnspendable ?? 0) !== 0n ? (
              <>
                {mint?.keysetBreakdown?.map((k) => {
                  const outstanding = (BigInt(k.issued) - BigInt(k.redeemed)).toString()
                  return (
                    <SubRow
                      key={k.keysetId}
                      label={`${k.keysetId.slice(0, 16)}${k.keysetId.length > 16 ? '…' : ''}`}
                      value={outstanding}
                      note={`${k.active ? 'active' : 'inactive'} · fee ${k.inputFeePpk} ppk`}
                    />
                  )
                })}
                {BigInt(r.provablyUnspendable ?? 0) !== 0n && (
                  <SubRow
                    label="↳ of which provably unspendable"
                    value={r.provablyUnspendable}
                    muted
                    note="declared never-redeemable · carve out from liabilities, becoming own capital"
                  />
                )}
              </>
            ) : null
          }
        />

        <Term
          sign="+"
          label="Proofs pending"
          value={r.proofsPending}
          hint="locked in an in-flight melt"
        />

        <div className="mt-1 pt-2" style={{ borderTop: '1px solid var(--viz-axis)' }}>
          <Term
            sign=""
            label="Own capital"
            value={r.ownCapital}
            emphasis
            /* Closes the arithmetic: the write-off is one level down under Ecash
               issued, so without this the visible terms do not reach this total. */
            hint={
              BigInt(r.provablyUnspendable ?? 0) !== 0n
                ? `incl. +${formatSat(r.provablyUnspendable)} unspendable ecash`
                : undefined
            }
            drill={
              <>
                <SubRow
                  label="Mint fees collected"
                  value={r.mintFeesCollected}
                  note="cumulative; taken by burning ecash"
                />
                <SubRow
                  label="Unclaimed obligations"
                  value={r.unclaimed}
                  note="INCLUDED here, but arguably owed — see below"
                />
                {BigInt(r.provablyUnspendable ?? 0) !== 0n && (
                  <SubRow
                    label="Unspendable ecash"
                    value={r.provablyUnspendable}
                    note="declared never-redeemable; raises equity"
                  />
                )}
                <SubRow
                  label="Unattributed"
                  value={(
                    BigInt(r.ownCapital) -
                    BigInt(r.mintFeesCollected) -
                    BigInt(r.unclaimed) -
                    BigInt(r.provablyUnspendable ?? 0)
                  ).toString()}
                  muted
                  note="routing income, fee rounding, channel reserve, initial capital"
                />
              </>
            }
          />
          <OfWhich
            label="net of unclaimed"
            value={(BigInt(r.ownCapital) - BigInt(r.unclaimed)).toString()}
            note="conservative: treats unclaimed as owed"
          />
        </div>
      </dl>

      <p className="mt-2 text-xs" style={{ color: 'var(--viz-muted)' }}>
        A level, not a signal — it accumulates routing fee income, rounding of Lightning fees up
        to whole sats, channel reserve and initial capitalisation. Only its change matters.
      </p>

    </Card>
  )
}

function Card({ children }: { children: ReactNode }) {
  return (
    <section
      className="rounded-xl border p-4"
      style={{ borderColor: 'var(--viz-border)', background: 'var(--viz-surface)' }}
    >
      {children}
    </section>
  )
}

/** A top-level term, expandable when it has components worth seeing. */
function Term({
  sign,
  label,
  value,
  hint,
  drill,
  emphasis,
}: {
  sign: string
  label: string
  value: string
  hint?: string
  drill?: ReactNode
  /** The result line of the identity, not one of its inputs. */
  emphasis?: boolean
}) {
  const [open, setOpen] = useState(false)
  const expandable = Boolean(drill)

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 py-1.5">
        <dt className="flex items-baseline gap-2">
          <span className="w-3 shrink-0 text-right font-mono" style={{ color: 'var(--viz-muted)' }}>
            {sign}
          </span>
          {expandable ? (
            <button
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="flex items-baseline gap-1.5 text-left"
              style={{ color: 'var(--viz-ink-2)' }}
            >
              <span aria-hidden className="text-[10px]" style={{ color: 'var(--viz-muted)' }}>
                {open ? '▾' : '▸'}
              </span>
              <span className="underline decoration-dotted underline-offset-2">{label}</span>
            </button>
          ) : (
            <span className="pl-3.5" style={{ color: 'var(--viz-ink-2)' }}>
              {label}
            </span>
          )}
          {hint && (
            <span className="text-xs" style={{ color: 'var(--viz-muted)' }}>
              {hint}
            </span>
          )}
        </dt>
        <dd
          className={`font-mono tabular-nums${emphasis ? ' font-semibold' : ''}`}
          style={{ color: 'var(--viz-ink)' }}
        >
          {formatSat(value)}
        </dd>
      </div>
      {open && drill && <div className="mb-1 ml-7 border-l pl-3" style={{ borderColor: 'var(--viz-grid)' }}>{drill}</div>}
    </div>
  )
}

function SubRow({
  label,
  value,
  note,
  muted,
}: {
  label: string
  value: string
  note?: string
  muted?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-xs">
      <dt className="flex items-baseline gap-2">
        <span style={{ color: muted ? 'var(--viz-muted)' : 'var(--viz-ink-2)' }}>{label}</span>
        {note && <span style={{ color: 'var(--viz-muted)' }}>{note}</span>}
      </dt>
      <dd
        className="font-mono tabular-nums"
        style={{ color: muted ? 'var(--viz-muted)' : 'var(--viz-ink-2)' }}
      >
        {formatSat(value)}
      </dd>
    </div>
  )
}

/**
 * An encumbrance on the term above, not a term of its own.
 *
 * Deliberately given no sign glyph and indented under the preceding line, so it
 * cannot be misread as something to add or subtract. It marks a portion of the
 * value above that is already committed.
 */
/**
 * Splits unclaimed into its two payment methods for the note line.
 *
 * On-chain is the measured half and Lightning is the remainder, because the two
 * numbers come from different places in CDK: the total from the append-only
 * ledger tables, the on-chain share from `mint_quote`. Deriving Lightning by
 * subtraction keeps the parts summing to the displayed total even if those two
 * sources disagree — with the residue landing on Lightning, where a discrepancy
 * is at least visible, rather than silently splitting the difference.
 *
 * Degrades to the unsplit wording when the mint snapshot is missing, which is
 * the case whenever the mint source failed but a reconciliation still exists
 * from an earlier tick.
 */
function unclaimedSplit(
  total: string,
  onchain: string | null | undefined,
  awaitingCredit: string | null | undefined,
): string {
  const base = 'paid but ecash not yet issued'
  if (onchain === null || onchain === undefined) return base

  const chain = BigInt(onchain)
  const ln = BigInt(total) - chain
  const pending = awaitingCredit ? BigInt(awaitingCredit) : 0n

  // Only ever one method in play — no point naming a split that is 0 / everything.
  //
  // "all on Lightning" is a true statement about THIS figure, which counts only
  // what CDK has booked. Said plainly while an unbooked on-chain deposit sits on
  // the row below, it reads instead as "no on-chain obligations" — so when one
  // is present the wording names the reason rather than inviting the reader to
  // reconcile two lines that look contradictory and are not.
  if (chain === 0n) {
    return pending > 0n
      ? `${base} · Lightning only — on-chain deposits not booked yet, see below`
      : `${base} · all on Lightning`
  }
  if (ln <= 0n) return `${base} · all on-chain`

  return `${base} · Lightning ${formatSat(ln.toString())} · on-chain ${formatSat(onchain)}`
}

/**
 * Note line for the wallet-vs-ledger cross-check.
 *
 * States the gap without editorialising on its size. A large constant gap is
 * expected — the ledger accumulator was seeded from a watermark rather than from
 * the wallet's first transaction — so calling it out as a problem here would be
 * wrong, and would compete with the rule that watches the thing that does
 * matter: the gap changing.
 */
/**
 * The cross-check row: what the divergence rule actually watches.
 *
 * Must stay term-for-term with `gapOf` in mintRules.ts. Every subtracted
 * component is wallet value CDK's ledger structurally cannot see — a deposit it
 * has not booked, dust it will never book, operator liquidity that never had a
 * quote — so what remains is the part genuinely unaccounted for.
 *
 * The RESIDUAL is the headline figure, not the ledger estimate. The estimate
 * itself is `Σ amount_paid − melts − in-flight`, which goes structurally negative
 * once the wallet is funded outside the quote system: those sats were never
 * booked as arriving but are certainly seen leaving. Showing −480,912 as the
 * value while the rule watched 665 made a healthy cross-check look broken.
 *
 * The estimate and the raw difference stay in the note, because a reader
 * comparing this panel against `cdk-mint-cli` needs to be able to reproduce
 * both numbers.
 */
function ledgerCrossCheck(r: Reconciliation): { value: string; note: string } {
  if (r.mintOnchainLedger === null || r.mintOnchainLedger === undefined) {
    return { value: '0', note: 'cross-check · not recorded' }
  }

  const raw = BigInt(r.mintOnchain) - BigInt(r.mintOnchainLedger)
  const explained =
    BigInt(r.depositsAwaitingCredit) +
    BigInt(r.dustReceived) +
    BigInt(r.depositsUnattributed ?? '0')
  const unexplained = raw - explained

  const ledger = ` · ledger reads ${formatSat(r.mintOnchainLedger)}`
  const derivation =
    explained === 0n
      ? `raw gap ${formatSat(raw.toString())}`
      : `raw gap ${formatSat(raw.toString())} less ${formatSat(explained.toString())} the ledger cannot see`

  return {
    value: unexplained.toString(),
    note:
      unexplained === 0n
        ? `${ledger} · fully explained`
        : `${ledger} · ${derivation}`,
  }
}


function OfWhich({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 pl-7 text-xs">
      <dt className="flex items-baseline gap-2">
        <span aria-hidden style={{ color: 'var(--viz-muted)' }}>
          ↳
        </span>
        <span style={{ color: 'var(--viz-ink-2)' }}>{label}</span>
        {note && <span style={{ color: 'var(--viz-muted)' }}>{note}</span>}
      </dt>
      <dd className="font-mono tabular-nums" style={{ color: 'var(--viz-ink-2)' }}>
        {formatSat(value)}
      </dd>
    </div>
  )
}


