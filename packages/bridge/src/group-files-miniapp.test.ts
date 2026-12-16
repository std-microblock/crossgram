import { describe, expect, it, vi } from 'vitest'
import {
  GROUP_FILES_MINI_APP_HTML,
  parseGroupFilesRange,
  registerGroupFilesMiniApp,
  signGroupFilesMiniAppToken,
  verifyGroupFilesMiniAppToken,
} from './group-files-miniapp.js'
import type { Context } from 'cordis'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'

describe('group files Mini App security', () => {
  it('round-trips signed browse tokens and rejects tampering', () => {
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'))
    const secret = Buffer.from('test-secret')
    const token = signGroupFilesMiniAppToken({
      kind: 'browse', platformId: 'qqnt', platformSessionId: 'session',
      conversationId: '2:group', title: 'Test Group', exp: 1_787_097_700,
    }, secret)

    expect(verifyGroupFilesMiniAppToken(token, secret)).toMatchObject({
      kind: 'browse', conversationId: '2:group', title: 'Test Group',
    })
    expect(verifyGroupFilesMiniAppToken(`${token.slice(0, -1)}x`, secret)).toBeUndefined()
    vi.useRealTimers()
  })

  it('rejects expired tokens and malformed byte ranges', () => {
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'))
    const secret = Buffer.from('test-secret')
    const expired = signGroupFilesMiniAppToken({
      kind: 'browse', platformId: 'qqnt', platformSessionId: 'session',
      conversationId: '2:group', title: 'Test Group', exp: 1,
    }, secret)
    expect(verifyGroupFilesMiniAppToken(expired, secret)).toBeUndefined()
    expect(parseGroupFilesRange('bytes=10-19', 100)).toEqual({ offset: 10, limit: 10 })
    expect(parseGroupFilesRange('bytes=100-', 100)).toBe(false)
    expect(parseGroupFilesRange('items=0-1', 100)).toBe(false)
    vi.useRealTimers()
  })

  it('ships folder navigation, search, pagination and downloads in the Mini App page', () => {
    expect(GROUP_FILES_MINI_APP_HTML).toContain('搜索当前文件夹')
    expect(GROUP_FILES_MINI_APP_HTML).toContain('data-folder')
    expect(GROUP_FILES_MINI_APP_HTML).toContain('/group-files/api/files')
    expect(GROUP_FILES_MINI_APP_HTML).toContain('/group-files/api/download')
    expect(GROUP_FILES_MINI_APP_HTML).not.toContain('./api/')
    expect(GROUP_FILES_MINI_APP_HTML).toContain('加载更多')
    expect(GROUP_FILES_MINI_APP_HTML).toContain('Telegram?.WebApp')
  })

  it('does not mount HTTP routes or RPC handlers when disabled', () => {
    const rpc = vi.fn()
    const get = vi.fn()
    const ctx = { mtproto: { register: rpc }, server: { baseUrl: 'https://relay.example/', get } } as unknown as Context
    registerGroupFilesMiniApp(ctx, { sessions: [] } as never, async () => { throw new Error('unused') }, { enabled: false })
    expect(rpc).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('embeds normalized base paths in HTML so URLs work without a trailing slash', async () => {
    const routes = new Map<string, (req: any, res: any) => Promise<void>>()
    const ctx = {
      mtproto: { register() {} },
      server: { baseUrl: 'https://relay.example/', get(path: string, handler: any) { routes.set(path, handler) } },
    } as unknown as Context
    registerGroupFilesMiniApp(ctx, { sessions: [] } as never, async () => { throw new Error('unused') }, {
      path: '/custom/files/',
      publicUrl: 'https://relay.example/proxy/files',
      secret: 'secret',
    })
    const res = response(() => {})
    await routes.get('/custom/files')!({}, res)
    expect(res.body).toContain('/proxy/files/api/files')
    expect(res.body).toContain('/proxy/files/api/download')
    expect(res.body).not.toContain('./api/')
  })
})

describe('group files Mini App attach menu', () => {
  it('advertises the attachment menu flags that clients filter on', async () => {
    const rpc = new Map<string, (context: unknown, request: any) => Promise<any>>()
    const ctx = {
      mtproto: {
        register(method: string, handler: (context: unknown, request: any) => Promise<any>) { rpc.set(method, handler) },
      },
      server: { baseUrl: 'https://relay.example/', get() {} },
    } as unknown as Context
    registerGroupFilesMiniApp(ctx, { sessions: [] } as never, async () => {
      throw new Error('the attach menu must not touch a platform session')
    }, {
      publicUrl: 'https://relay.example/group-files', secret: 'secret', tokenTtlSeconds: 600,
    })

    const attach = await rpc.get('messages.getAttachMenuBots')!({}, {})
    const decoded = new TlBinaryReader(
      __tlReaderMap,
      TlBinaryWriter.serializeObject(__tlWriterMap, attach),
    ).object() as any

    // 桌面端用 `user->botInfo->supportsAttachMenu`（Telegram/SourceFiles/inline_bots/
    // bot_attach_web_view.cpp:178，值取自 data/data_session.cpp:698 的 `user.bot_attach_menu`）
    // 过滤 `attachMenuBots.users`，缺这个位就把条目整条丢掉，附件菜单里就没有「群文件」。
    expect(decoded.users[0]).toMatchObject({ botAttachMenu: true, attachMenuEnabled: true })
    expect(decoded.bots[0]).toMatchObject({
      showInAttachMenu: true, shortName: '群文件', peerTypes: [{ _: 'attachMenuPeerTypeChat' }],
    })
  })
})

describe('group files Mini App E2E', () => {
  it('opens from the Telegram attachment menu, lists folders and streams a ranged download', async () => {
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'))
    const rpc = new Map<string, (context: unknown, request: any) => Promise<any>>()
    const routes = new Map<string, (request: any, response: any) => Promise<void>>()
    const bytes = new TextEncoder().encode('group-file')
    const platform = {
      listGroupFiles: vi.fn(async () => ({ items: [{
        type: 'folder' as const, id: 'folder', parentId: '', name: '资料',
        createTime: 1, modifyTime: 2, creatorId: '1', creatorName: 'Alice', fileCount: 1,
      }, {
        type: 'file' as const, id: 'file', parentId: '', name: 'manual.txt', size: bytes.length,
        uploadTime: 3, modifyTime: 4, downloadCount: 5, uploaderId: '2', uploaderName: 'Bob',
        media: {
          id: 'media', kind: 'file' as const, name: 'manual.txt', mimeType: 'text/plain', size: bytes.length,
          locator: { fileUuid: 'file' },
        },
      }] })),
      async *downloadMedia(_session: unknown, _media: unknown, options: { offset?: number, limit?: number }) {
        const offset = options.offset ?? 0
        yield bytes.subarray(offset, offset + (options.limit ?? bytes.length))
      },
    }
    const session = { platformId: 'qqnt', platformSessionId: 'session', userId: 'self' }
    const ctx = {
      mtproto: { register(method: string, handler: typeof rpc extends Map<string, infer H> ? H : never) { rpc.set(method, handler) } },
      server: {
        baseUrl: 'https://relay.example/',
        get(path: string, handler: typeof routes extends Map<string, infer H> ? H : never) { routes.set(path, handler) },
      },
    } as unknown as Context
    const state = {
      platform, session,
      dialogs: { resolveInputConversation: vi.fn(async () => ({ id: '2:group', kind: 'group', title: 'Test Group' })) },
    }
    const platforms = { sessions: [{ registrationId: 'qqnt', platform, session }] }
    registerGroupFilesMiniApp(ctx, platforms as never, async () => state as never, {
      publicUrl: 'https://relay.example/group-files', secret: 'secret', tokenTtlSeconds: 600,
    })

    const attach = await rpc.get('messages.getAttachMenuBots')!({}, {})
    const serialized = TlBinaryWriter.serializeObject(__tlWriterMap, attach)
    expect(new TlBinaryReader(__tlReaderMap, serialized).object()).toMatchObject({ _: 'attachMenuBots' })
    const opened = await rpc.get('messages.requestWebView')!({}, {
      bot: { _: 'inputUser', userId: attach.bots[0].botId },
      peer: { _: 'inputPeerChannel', channelId: 1 },
    })
    const browseToken = new URL(opened.url).searchParams.get('token')
    expect(browseToken).toBeTruthy()

    let listed: any
    await routes.get('/group-files/api/files')!({
      url: `https://relay.example/group-files/api/files?token=${encodeURIComponent(browseToken)}`,
    }, response((value) => { listed = value }))
    expect(listed).toMatchObject({
      title: 'Test Group',
      items: [{ type: 'folder', name: '资料' }, { type: 'file', name: 'manual.txt' }],
    })
    expect(platform.listGroupFiles).toHaveBeenCalledWith(session, { id: '2:group' }, {
      folderId: undefined, cursor: undefined, limit: 100,
    })

    const downloadResponse = response(() => {})
    await routes.get('/group-files/api/download')!({
      url: `https://relay.example/group-files/api/download?token=${encodeURIComponent(listed.items[1].downloadToken)}`,
      headers: new Headers({ range: 'bytes=1-4' }),
    }, downloadResponse)
    expect(downloadResponse.status).toBe(206)
    expect(downloadResponse.headers.get('content-range')).toBe(`bytes 1-4/${bytes.length}`)
    expect(new TextDecoder().decode(await collectStream(downloadResponse.body))).toBe('roup')
    vi.useRealTimers()
  })
})

function response(onJson: (value: unknown) => void) {
  return {
    status: 200,
    headers: new Headers(),
    body: undefined as ReadableStream<Uint8Array> | string | undefined,
    json: onJson,
  }
}

async function collectStream(stream: ReadableStream<Uint8Array> | string | undefined): Promise<Uint8Array> {
  if (!stream) return new Uint8Array()
  if (typeof stream === 'string') return new TextEncoder().encode(stream)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
