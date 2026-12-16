import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import type { RpcHandler, ServerRpcContext } from '@mtproto-relay/mtproto'
import { registerRpcStubs, startupRpcHandlers } from './rpc-stubs.js'

function roundTrip(object: tl.TlObject): tl.TlObject {
  const bytes = TlBinaryWriter.serializeObject(__tlWriterMap, object)
  return new TlBinaryReader(__tlReaderMap, bytes).object() as tl.TlObject
}

describe('post-login startup responses', () => {
  it('covers every optional RPC repeatedly requested by Telegram Desktop', () => {
    expect(Object.keys(startupRpcHandlers).sort()).toEqual([
      'account.getCollectibleEmojiStatuses',
      'account.getContentSettings',
      'account.getDefaultEmojiStatuses',
      'account.getReactionsNotifySettings',
      'aicompose.getTones',
      'communities.getJoinedCommunities',
      'help.getCountriesList',
      'help.getPeerColors',
      'help.getPeerProfileColors',
      'help.getPremiumPromo',
      'help.getPromoData',
      'help.getTermsOfServiceUpdate',
      'messages.getEmojiGroups',
      'messages.getEmojiStickerGroups',
      'messages.getFeaturedEmojiStickers',
      'messages.getFeaturedStickers',
      'messages.getPaidReactionPrivacy',
      'messages.getPinnedSavedDialogs',
      'messages.getSavedGifs',
      'messages.getSavedReactionTags',
      'payments.getStarGiftActiveAuctions',
      'payments.getStarsStatus',
      'payments.getStarsTopupOptions',
      'stories.getAllStories',
      'stories.getStoriesArchive',
    ])
  })

  it.each(Object.entries(startupRpcHandlers))('%s returns a serializable non-error TL object', (_method, handler) => {
    const response = handler()
    expect(response._).not.toBe('mt_rpc_error')
    const bare = response as unknown as { _: string, items: unknown[] }
    if (bare._ === 'vector') {
      expect(bare.items).toEqual([])
      return
    }
    expect(roundTrip(response as tl.TlObject)._).toBe(response._)
  })

  it('registers help.getCountriesList once with the +888 CrossGram entry', async () => {
    const handlers = new Map<string, RpcHandler[]>()
    const ctx = {
      mtproto: {
        register: vi.fn((method: string, handler: RpcHandler) => {
          const list = handlers.get(method) ?? []
          list.push(handler)
          handlers.set(method, list)
          return () => {}
        }),
      },
    } as unknown as Context
    registerRpcStubs(ctx, vi.fn(), { dcId: 1 })
    const list = handlers.get('help.getCountriesList') ?? []
    expect(list).toHaveLength(1)
    const response = await list[0]!({} as ServerRpcContext, {
      _: 'help.getCountriesList', langCode: 'en', hash: 0,
    })
    expect(response).toMatchObject({
      _: 'help.countriesList',
      countries: [{ iso2: 'XD', countryCodes: [{ countryCode: '888' }] }],
    })
  })
})
