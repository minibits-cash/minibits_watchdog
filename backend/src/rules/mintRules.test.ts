import { describe, expect, it } from 'vitest'
import { classifyMelt } from './mintRules'
import type { MeltInFlight } from '../sources/mint/mintSource'

/**
 * Each case is a shape found among the 29 stuck melts cleaned up on 2026-09-30,
 * plus the ones that must NOT alert: a live melt, and an HTLC still routing.
 */
const NOW = 1_800_000_000
const GRACE = 15 * 60

const melt = (over: Partial<MeltInFlight> = {}): MeltInFlight => ({
    quoteId: '01a0ebc6-107d-75a2-8a5e-4e12241834e3',
    unit: 'sat',
    quoteState: 'PENDING',
    amountSat: '4321',
    inputsSat: '4364',
    createdAt: NOW - 3600,
    paymentMethod: 'bolt11',
    paymentHash: 'ab'.repeat(32),
    sagaState: 'payment_attempted',
    hasFinalization: false,
    lnd: { status: 'NOT_FOUND' },
    ...over,
})

const kind = (m: MeltInFlight) => classifyMelt(m, NOW, GRACE)?.kind ?? null

describe('classifyMelt', () => {
    it('flags every shape CDK never resolves', () => {
        expect(kind(melt())).toBe('UNRESOLVABLE') // LND never started it
        expect(kind(melt({ lnd: { status: 'FAILED', reason: 'FAILURE_REASON_NO_ROUTE' } }))).toBe('UNRESOLVABLE')
        expect(kind(melt({ lnd: { status: 'SUCCEEDED' } }))).toBe('UNRESOLVABLE')
        expect(kind(melt({ sagaState: null, lnd: undefined }))).toBe('UNRESOLVABLE') // no saga
        expect(kind(melt({ quoteState: 'PAID', sagaState: null }))).toBe('UNRESOLVABLE') // nutshell leftover
    })

    it('leaves alone what CDK will still close', () => {
        expect(kind(melt({ createdAt: NOW - 60 }))).toBeNull() // inside the grace period
        expect(kind(melt({ lnd: { status: 'IN_FLIGHT' } }))).toBe('IN_FLIGHT')
        expect(kind(melt({ lnd: { status: 'UNAVAILABLE' } }))).toBeNull() // could not ask
        expect(kind(melt({ paymentMethod: 'onchain', paymentHash: null }))).toBeNull()
    })
})
