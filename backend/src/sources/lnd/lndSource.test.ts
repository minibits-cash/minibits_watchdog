import { describe, expect, it } from 'vitest'
import { mapChannels } from './lndSource'

/**
 * mapChannels joins three lnd responses that do not share a shape, so the checks
 * here are the joins: fee policy onto the right channel, HTLCs split by
 * direction, and pending channels folded in from their `.channel` wrapper.
 *
 * Both field spellings are exercised deliberately. lnd is read through a client
 * that may hand back camelCase or snake_case depending on version, and a missed
 * spelling reads as zero — which on this screen is a channel that looks empty
 * rather than one that failed to parse.
 */
const listChannels = {
    channels: [
        {
            active: true,
            chanId: '111',
            channelPoint: 'aa:0',
            remotePubkey: 'ffff',
            peerAlias: 'peer-one',
            capacity: '1000000',
            localBalance: '600000',
            remoteBalance: '390000',
            unsettledBalance: '9000',
            pendingHtlcs: [
                { incoming: true, amount: '5000' },
                { incoming: false, amount: '4000' },
                { incoming: true, amount: '0' },
            ],
            uptime: '90',
            lifetime: '100',
            totalSatoshisSent: '7',
            totalSatoshisReceived: '8',
        },
        { active: false, chan_id: '222', channel_point: 'bb:1', capacity: '500000' },
    ],
}

const feeReport = {
    channelFees: [{ chanId: '111', baseFeeMsat: '1000', feePerMil: '350' }],
}

const pendingChannels = {
    waitingCloseChannels: [
        { channel: { channelPoint: 'cc:2', remoteNodePub: 'aaaa', capacity: '250000' } },
    ],
    pendingForceClosingChannels: [
        {
            channel: { channel_point: 'dd:3', remote_node_pub: 'bbbb', capacity: '400000' },
            limboBalance: '12345',
            blocksTilMaturity: 144,
        },
    ],
}

describe('mapChannels', () => {
    const out = mapChannels(listChannels, feeReport, pendingChannels)
    const byPoint = (p: string) => out.find((c) => c.channelPoint === p)!

    it('splits pending HTLCs by direction and sums each side', () => {
        const c = byPoint('aa:0')
        expect([c.htlcsIn, c.htlcsOut]).toEqual([2, 1])
        expect([c.htlcInSat, c.htlcOutSat]).toEqual([5000, 4000])
    })

    it('merges the fee policy onto the matching channel only', () => {
        expect(byPoint('aa:0').baseFeeMsat).toBe(1000)
        expect(byPoint('aa:0').feePpm).toBe(350)
        // No FeeReport row: null, never 0 — zero is a real fee policy.
        expect(byPoint('bb:1').baseFeeMsat).toBeNull()
    })

    it('reads snake_case as well as camelCase', () => {
        expect(byPoint('bb:1').chanId).toBe('222')
        expect(byPoint('bb:1').capacitySat).toBe(500_000)
    })

    it('derives status from active and from which pending list a channel is in', () => {
        expect(byPoint('aa:0').status).toBe('ACTIVE')
        expect(byPoint('bb:1').status).toBe('INACTIVE')
        expect(byPoint('cc:2').status).toBe('CLOSING')
        expect(byPoint('dd:3').status).toBe('FORCE_CLOSING')
    })

    it('carries limbo and maturity for a force close', () => {
        expect(byPoint('dd:3').limboSat).toBe(12_345)
        expect(byPoint('dd:3').blocksTilMaturity).toBe(144)
        expect(byPoint('cc:2').limboSat).toBeNull()
    })

    it('returns open channels before pending ones, and every channel once', () => {
        expect(out).toHaveLength(4)
        expect(out.map((c) => c.channelPoint)).toEqual(['aa:0', 'bb:1', 'cc:2', 'dd:3'])
    })
})
