import { describe, expect, it } from 'vitest'
import { DriftRow, driftLevel, medianRow } from './reconciliationRules'

/**
 * The one thing worth a check here: that a short excursion at a window endpoint
 * no longer decides the alert. This is the defect that produced repeated false
 * CRITICALs on 2026-09-09..11 — a melt's proofs going PENDING before lnd locked
 * the HTLC, read as a six-hour reserve drain.
 */
const row = (ownCapitalSat: number, minute: number): DriftRow => ({
    ownCapital: BigInt(ownCapitalSat) * 1000n,
    unclaimed: 0n,
    depositsAwaitingCredit: 0n,
    dustReceived: 0n,
    coldStorage: 0n,
    provablyUnspendable: 0n,
    mintFeesCollected: 0n,
    observation: { observedAt: new Date(minute * 60_000) },
})

describe('drift endpoints', () => {
    it('subtracts every explained term from the level', () => {
        expect(
            driftLevel({ ...row(1_000, 0), unclaimed: 300_000n, mintFeesCollected: 200_000n }),
        ).toBe(500_000n)
    })

    it('rejects a two-tick spike inside the endpoint block', () => {
        const block = [row(10_000, 0), row(260_000, 5), row(260_000, 10), row(10_000, 15), row(10_000, 20)]
        expect(medianRow(block).ownCapital).toBe(10_000_000n)
    })

    it('still tracks a sustained move', () => {
        const before = [row(10_000, 0), row(10_000, 5), row(10_000, 10)]
        const after = [row(9_000, 355), row(9_000, 360), row(9_000, 365)]
        expect(medianRow(after).ownCapital - medianRow(before).ownCapital).toBe(-1_000_000n)
    })

    it('is the outermost row when the block is one row, as on a short history', () => {
        expect(medianRow([row(42, 0)]).ownCapital).toBe(42_000n)
    })
})
