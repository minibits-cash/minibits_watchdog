import type { MintSnapshot } from '@/lib/types'
import { StatusPill } from './StatusPill'

/**
 * bitcoind's reachability, beside LND and the mint.
 *
 * Sits in the header rather than in a card because a dead chain source is not a
 * missing detail — it CHANGES THE ACCOUNTS. An on-chain deposit that cannot be
 * attributed stays PENDING, and a pending deposit is reported as awaiting
 * credit, so own capital reads low for as long as the outage lasts. The figures
 * stay plausible throughout, which is exactly why the state needs to be visible
 * without opening anything.
 *
 * Renders NOTHING when bitcoind is not configured, and nothing on observations
 * recorded before the field existed. Both mirror `mint_chain_source_unreachable`
 * deliberately: unset is a deployment choice rather than a fault, and absence is
 * not evidence of failure. A permanent grey "—" for either would train the
 * operator to read this corner of the header as decorative.
 */
export function ChainSourcePill({ mint }: { mint: MintSnapshot | null | undefined }) {
  const chain = mint?.raw?.chainSource

  if (!chain || chain.configured === false) return null

  return (
    <span title={chain.ok ? undefined : (chain.error ?? undefined)}>
      bitcoind <StatusPill status={chain.ok ? 'OK' : 'UNREACHABLE'} />
    </span>
  )
}
