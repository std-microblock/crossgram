import { describe, expect, it, vi } from 'vitest'
import type { IMMessage } from './platform.js'
import type { BridgeSessionState } from './session-service.js'
import { VirtualForwardSources, type VirtualForwardSource } from './virtual-forward.js'

const state = {} as BridgeSessionState
const peer = { _: 'inputPeerChat', chatId: 42 } as const
const message: IMMessage = {
  id: 'archived', conversationId: 'source', senderId: 'alice', timestamp: 1,
  content: { parts: [{ type: 'text', text: 'hi' }] },
}

function source(content?: Awaited<ReturnType<VirtualForwardSource['resolve']>>): VirtualForwardSource {
  return { resolve: vi.fn(async () => content) }
}

describe('virtual forward sources', () => {
  it('falls through to the next source until one owns the peer', async () => {
    const registry = new VirtualForwardSources()
    const foreign = source(undefined)
    const owner = source({
      conversation: { id: 'source' },
      messages: [{ sourceId: 'archived', source: message }],
    })
    registry.register(foreign)
    registry.register(owner)

    await expect(registry.resolve(state, peer, [1])).resolves.toMatchObject({
      conversation: { id: 'source' },
      messages: [{ sourceId: 'archived' }],
    })
    expect(foreign.resolve).toHaveBeenCalledWith(state, peer, [1])
    expect(owner.resolve).toHaveBeenCalledWith(state, peer, [1])
  })

  it('stops asking sources once one answers', async () => {
    const registry = new VirtualForwardSources()
    const owner = source({ conversation: { id: 'source' }, messages: [] })
    const later = source(undefined)
    registry.register(owner)
    registry.register(later)

    await expect(registry.resolve(state, peer, [1])).resolves.toMatchObject({
      conversation: { id: 'source' },
    })
    expect(later.resolve).not.toHaveBeenCalled()
  })

  it('forgets a source when its disposal runs, so a disposed plugin cannot answer', async () => {
    const registry = new VirtualForwardSources()
    const owner = source({ conversation: { id: 'source' }, messages: [] })
    const dispose = registry.register(owner)
    dispose()

    await expect(registry.resolve(state, peer, [1])).resolves.toBeUndefined()
    expect(owner.resolve).not.toHaveBeenCalled()
  })
})
