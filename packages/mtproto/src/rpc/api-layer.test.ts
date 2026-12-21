import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { __tlReaderMapWithCompat, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import {
  CURRENT_API_LAYER,
  getApiLayerReaderMap,
  getApiLayerResponseAdapter,
  getApiLayerWriterMap,
  resolveApiSchemaLayer,
} from './api-layer.js'
import generatedHistoricalReaderMap from './generated-historical-reader-map.js'

const schemaDirectory = fileURLToPath(new URL('../../schema/api/', import.meta.url))
const schemaManifest = JSON.parse(readFileSync(resolve(schemaDirectory, 'manifest.json'), 'utf8'))

function constructorFromLocalSchema(layer: number, name: string): number {
  const resolvedLayer = resolveApiSchemaLayer(layer)
  if (resolvedLayer === null) throw new Error(`no local schema for layer ${layer}`)
  const record = schemaManifest.layers[String(resolvedLayer)]
  const schema = readFileSync(resolve(schemaDirectory, record.file), 'utf8')
  const match = schema.match(new RegExp(`^${name.replace('.', '\\.') }#([0-9a-f]{1,8})\\b`, 'm'))
  if (!match) throw new Error(`${name} is missing from schema layer ${resolvedLayer}`)
  return Number.parseInt(match[1], 16)
}

const message = {
  _: 'message', id: 7,
  fromId: { _: 'peerUser', userId: 42 },
  peerId: { _: 'peerUser', userId: 42 },
  // Legacy layers (e.g. Layer 117) name the destination field `toId`.
  // The current schema uses `peerId`; supplying both lets the historical
  // writer exercise its real required field while newer writers ignore the
  // legacy alias.
  toId: { _: 'peerUser', userId: 42 },
  date: 1_800_000_000,
  message: 'legacy wire message',
} as tl.RawMessage & { toId: { _: 'peerUser', userId: number } }

describe('API layer response writers', () => {
  it('exposes the pre-generated historical reader union', () => {
    const legacyGetHistory = constructorFromLocalSchema(105, 'messages.getHistory')
    const layer234GetTranscriptionModels = constructorFromLocalSchema(234, 'messages.getTranscriptionModels')

    expect(schemaManifest.latestLayer).toBe(234)
    expect(Object.keys(generatedHistoricalReaderMap)).toHaveLength(3_858)
    expect(generatedHistoricalReaderMap[legacyGetHistory]).toBeTypeOf('function')
    expect(generatedHistoricalReaderMap[layer234GetTranscriptionModels]).toBeTypeOf('function')
  })

  it('resolves layers 230-234 from the refreshed mirror and clamps newer layers to 234', () => {
    expect(resolveApiSchemaLayer(230)).toBe(230)
    expect(resolveApiSchemaLayer(231)).toBe(230)
    expect(resolveApiSchemaLayer(232)).toBe(232)
    expect(resolveApiSchemaLayer(233)).toBe(233)
    expect(resolveApiSchemaLayer(234)).toBe(234)
    expect(resolveApiSchemaLayer(235)).toBe(234)
  })

  it('writes a layer 234 dialog list from layer 229-shaped response objects', () => {
    const result = {
      _: 'messages.dialogs',
      dialogs: [{
        _: 'dialog', peer: { _: 'peerUser', userId: 42 }, topMessage: 7,
        readInboxMaxId: 7, readOutboxMaxId: 7, unreadCount: 0,
        unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
        notifySettings: { _: 'peerNotifySettings' },
      }],
      messages: [message],
      chats: [],
      users: [{ _: 'user', id: 42, firstName: 'Alice' }],
    }
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 234), result)
    expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true))
      .toBe(constructorFromLocalSchema(234, 'messages.dialogs'))
    expect(getApiLayerReaderMap(234)).not.toBeNull()
    const decoded = new TlBinaryReader(getApiLayerReaderMap(234)!, bytes).object() as any
    expect(decoded).toMatchObject({
      _: 'messages.dialogs',
      dialogs: [{ _: 'dialog', peer: { _: 'peerUser', userId: 42 } }],
      messages: [{ _: 'message', id: 7, message: 'legacy wire message' }],
      users: [{ _: 'user', id: 42, firstName: 'Alice' }],
    })
    expect(decoded.topics).toBeUndefined()
  })

  it('round-trips a layer 234-only constructor introduced by the schema refresh', () => {
    const action = { _: 'messageActionBotInvite', inviterId: Long.fromInt(42) }
    const bytes = TlBinaryWriter.serializeObject(
      getApiLayerWriterMap(__tlWriterMap, 234),
      action as unknown as tl.TlObject,
    )
    expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true))
      .toBe(constructorFromLocalSchema(234, 'messageActionBotInvite'))
    const decoded = new TlBinaryReader(getApiLayerReaderMap(234)!, bytes).object() as any
    expect(decoded).toMatchObject({ _: 'messageActionBotInvite', inviterId: Long.fromInt(42) })
  })

  it.each([
    198, 200, 204, 216, 220, 222, 223, 224, 226,
  ])('writes the Message constructor sourced from the local schema for layer %i', (layer) => {
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, layer), message)
    expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true))
      .toBe(constructorFromLocalSchema(layer, 'message'))

    const decoded = new TlBinaryReader(__tlReaderMapWithCompat, bytes).object() as tl.RawMessage
    expect(decoded).toMatchObject({
      _: 'message', id: 7, peerId: { _: 'peerUser', userId: 42 }, message: 'legacy wire message',
    })
  })

  it('keeps the base writer map for layers older than the local mirror', () => {
    expect(getApiLayerWriterMap(__tlWriterMap, 1)).toBe(__tlWriterMap)
    expect(getApiLayerWriterMap(__tlWriterMap, null)).toBe(__tlWriterMap)
  })

  it('encodes recalled markers in reserved message flag bits without changing the constructor id', () => {
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, CURRENT_API_LAYER), {
      ...message, recalled: true, recalledVisible: true,
    } as tl.RawMessage & { recalled: boolean, recalledVisible: boolean })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(constructorFromLocalSchema(CURRENT_API_LAYER, 'message'))
    expect(view.getUint32(4, true) & (1 << 12)).not.toBe(0)
    expect(view.getUint32(8, true) & (1 << 30)).not.toBe(0)
  })

  it('encodes the recalled bit on legacy layers that do not have flags2', () => {
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 117), {
      ...message, recalled: true,
    } as tl.RawMessage & { recalled: boolean })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(constructorFromLocalSchema(117, 'message'))
    expect(view.getUint32(4, true) & (1 << 12)).not.toBe(0)
  })

  it.each([227, 228])('round-trips custom service actions for Layer %i', (layer) => {
    const service: tl.RawMessageService = {
      _: 'messageService', id: 8,
      fromId: { _: 'peerUser', userId: 42 },
      peerId: { _: 'peerChannel', channelId: 7 },
      date: 1_800_000_000,
      action: { _: 'messageActionCustomAction', message: 'Alice joined the group' },
    }
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, layer), service)
    const readerMap = getApiLayerReaderMap(layer)
    expect(readerMap).not.toBeNull()
    const decoded = new TlBinaryReader(readerMap!, bytes).object() as tl.RawMessageService
    expect(decoded).toMatchObject({
      _: 'messageService',
      action: { _: 'messageActionCustomAction', message: 'Alice joined the group' },
    })
  })

  it('serializes a Layer 228 authorization with its generated reader and writer', () => {
    const authorization = {
      _: 'auth.authorization', flags: 0, setupPasswordRequired: false,
      user: {
        _: 'user', flags: 0, self: true, premium: true, id: 42, accessHash: Long.ZERO,
        firstName: 'Bridge', phone: '15550000000', status: { _: 'userStatusRecently' },
      },
    } as unknown as tl.TlObject
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 228), authorization)
    expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true))
      .toBe(constructorFromLocalSchema(228, 'user'))

    const readerMap = getApiLayerReaderMap(228)
    expect(readerMap).not.toBeNull()
    const decoded = new TlBinaryReader(readerMap!, bytes).object() as { user: tl.RawUser }
    expect(decoded.user).toMatchObject({
      _: 'user', self: true, premium: true, id: 42, accessHash: Long.ZERO,
      firstName: 'Bridge', phone: '15550000000', status: { _: 'userStatusRecently' },
    })
  })

  it('serializes a complete AyuGram layer 224 object graph with its generated reader and writer', () => {
    const result: tl.messages.RawDialogs = {
      _: 'messages.dialogs',
      dialogs: [{
        _: 'dialog', peer: { _: 'peerUser', userId: 42 }, topMessage: 7,
        readInboxMaxId: 7, readOutboxMaxId: 7, unreadCount: 0,
        unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
        notifySettings: { _: 'peerNotifySettings' },
      }],
      messages: [message],
      chats: [],
      users: [{ _: 'user', id: 42, firstName: 'Alice', contact: true, mutualContact: true }],
    }

    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 224), result)
    const readerMap = getApiLayerReaderMap(224)
    expect(readerMap).not.toBeNull()
    const decoded = new TlBinaryReader(readerMap!, bytes).object() as tl.messages.RawDialogs

    expect(decoded.dialogs).toHaveLength(1)
    expect(decoded.messages).toMatchObject([{ _: 'message', id: 7, message: 'legacy wire message' }])
    expect(decoded.users).toMatchObject([{ _: 'user', id: 42, firstName: 'Alice' }])
  })

  it('selects every constructor from the complete AyuGram layer 224 profile', () => {
    const full: tl.RawUserFull = {
      _: 'userFull', id: 42,
      settings: { _: 'peerSettings' },
      notifySettings: { _: 'peerNotifySettings' },
      commonChatsCount: 0,
    }
    const service: tl.RawMessageService = {
      _: 'messageService', id: 8,
      fromId: { _: 'peerUser', userId: 42 },
      peerId: { _: 'peerUser', userId: 42 },
      date: 1_800_000_000,
      action: { _: 'messageActionEmpty' },
    }
    const dialog: tl.RawDialog = {
      _: 'dialog', peer: { _: 'peerUser', userId: 42 }, topMessage: 7,
      readInboxMaxId: 7, readOutboxMaxId: 7, unreadCount: 0,
      unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
      notifySettings: { _: 'peerNotifySettings' },
    }
    const writerMap = getApiLayerWriterMap(__tlWriterMap, 224)
    const constructor = (value: { _: string }) => {
      const bytes = TlBinaryWriter.serializeObject(writerMap, value)
      return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
    }

    expect(resolveApiSchemaLayer(224)).toBe(224)
    expect(constructor(message)).toBe(0x3ae56482)
    expect(constructor(dialog)).toBe(0xfc89f7f3)
    expect(constructor(full)).toBe(0x06cbe645)
    expect(constructor(service)).toBe(0x7a800e0a)
    expect(constructor(full)).toBe(constructorFromLocalSchema(224, 'userFull'))
    expect(writerMap.message).not.toBe(__tlWriterMap.message)
    expect(writerMap.userFull).not.toBe(__tlWriterMap.userFull)
    expect(writerMap.messageService).not.toBe(__tlWriterMap.messageService)
  })

  it('keeps historical layer 223 as its own complete Git snapshot', () => {
    const full: tl.RawUserFull = {
      _: 'userFull', id: 42,
      settings: { _: 'peerSettings' },
      notifySettings: { _: 'peerNotifySettings' },
      commonChatsCount: 0,
    }
    const bytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 223), full)
    const constructor = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
    expect(resolveApiSchemaLayer(223)).toBe(223)
    expect(constructor).toBe(0xa02bc13e)
    expect(constructor).toBe(constructorFromLocalSchema(223, 'userFull'))
  })
})

describe('API layer response downgrade', () => {
  const inlineKeyboardMessage = {
    _: 'message', id: 11,
    fromId: { _: 'peerUser', userId: 42 },
    peerId: { _: 'peerUser', userId: 42 },
    date: 1_800_000_000,
    message: 'management bot',
    replyMarkup: {
      _: 'replyInlineMarkup',
      rows: [{
        _: 'keyboardInlineButtonRow',
        buttons: [
          {
            _: 'keyboardInlineButton', text: 'Open', style: { _: 'keyboardButtonStyle', bgPrimary: true },
            type: { _: 'inlineButtonTypeUrl', url: 'https://example.com/status' },
          },
          {
            _: 'keyboardInlineButton', text: 'Refresh',
            type: { _: 'inlineButtonTypeCallback', data: new Uint8Array([1, 2, 3]) },
          },
        ],
      }],
    },
  } as unknown as tl.RawMessage

  const slice = {
    _: 'messages.dialogsSlice', count: 1,
    dialogs: [{
      _: 'dialog', peer: { _: 'peerUser', userId: 42 }, topMessage: 11,
      readInboxMaxId: 11, readOutboxMaxId: 11, unreadCount: 0,
      unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
      notifySettings: { _: 'peerNotifySettings' },
    }],
    messages: [inlineKeyboardMessage],
    chats: [],
    users: [{ _: 'user', id: 42, firstName: 'CrossGram' }],
  } as unknown as tl.messages.RawDialogsSlice

  it('rewrites the newest inline keyboard into legacy button rows for older clients', () => {
    const adapter = getApiLayerResponseAdapter(228)
    expect(adapter.schemaLayer).toBe(228)
    const adapted = adapter.adapt(slice) as any
    const markup = adapted.messages[0].replyMarkup

    expect(markup._).toBe('replyInlineMarkup')
    expect(markup.rows).toEqual([{
      _: 'keyboardButtonRow',
      buttons: [
        {
          _: 'keyboardButtonUrl', text: 'Open', url: 'https://example.com/status',
          style: { _: 'keyboardButtonStyle', bgPrimary: true },
        },
        { _: 'keyboardButtonCallback', text: 'Refresh', data: new Uint8Array([1, 2, 3]) },
      ],
    }])
    // Untouched values keep their identity instead of being cloned.
    expect(adapted.users).toBe(slice.users)
    expect(adapted.dialogs).toBe(slice.dialogs)
  })

  it('keeps the newest inline keyboard for clients that negotiate it', () => {
    const adapter = getApiLayerResponseAdapter(CURRENT_API_LAYER)
    expect(adapter.schemaLayer).toBe(CURRENT_API_LAYER)
    expect(adapter.adapt(slice)).toBe(slice)
  })

  it('drops a button whose action the legacy layer cannot represent', () => {
    const adapter = getApiLayerResponseAdapter(228)
    const adapted = adapter.adapt({
      _: 'replyInlineMarkup',
      rows: [{
        _: 'keyboardInlineButtonRow',
        buttons: [
          { _: 'keyboardInlineButton', text: 'Open', type: { _: 'inlineButtonTypeUrl', url: 'https://example.com' } },
        ],
      }],
    }) as any
    expect(adapted.rows[0].buttons).toEqual([
      { _: 'keyboardButtonUrl', text: 'Open', url: 'https://example.com' },
    ])
  })

  it('serializes a downgraded dialog list that a layer 228 client can parse', () => {
    const adapter = getApiLayerResponseAdapter(228)
    const legacyReader = getApiLayerReaderMap(228)
    expect(legacyReader).not.toBeNull()

    // Without the downgrade the layer-229 constructors leak into the response
    // and the client rejects the whole result (CLIENT_RESPONSE_PARSE_FAILED).
    const rawBytes = TlBinaryWriter.serializeObject(getApiLayerWriterMap(__tlWriterMap, 228), slice)
    expect(() => new TlBinaryReader(legacyReader!, rawBytes).object()).toThrow()

    const adaptedBytes = TlBinaryWriter.serializeObject(
      getApiLayerWriterMap(__tlWriterMap, 228),
      adapter.adapt(slice),
    )
    const decoded = new TlBinaryReader(legacyReader!, adaptedBytes).object() as any
    expect(decoded).toMatchObject({
      _: 'messages.dialogsSlice',
      messages: [{ _: 'message', message: 'management bot', replyMarkup: {
        _: 'replyInlineMarkup',
        rows: [{ _: 'keyboardButtonRow', buttons: [
          { _: 'keyboardButtonUrl', text: 'Open', url: 'https://example.com/status' },
          { _: 'keyboardButtonCallback', text: 'Refresh' },
        ] }],
      } }],
    })
  })
})
