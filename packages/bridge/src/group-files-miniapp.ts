import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from 'cordis'
import { RpcError, type ServerRpcContext } from '@mtproto-relay/mtproto'
import Long from 'long'
import type { BridgeSessionState } from './session-service.js'
import type { IMMedia } from './platform.js'
import type { IMPlatformService } from './platform-service.js'
import { makeUser } from './synthetic.js'
import { clampInt, unixNow } from './util/async.js'
import { stableId } from './util/ids.js'
import { isPlainObject } from './util/json.js'

export interface GroupFilesMiniAppConfig {
  enabled?: boolean
  path?: string
  publicUrl?: string
  secret?: string
  tokenTtlSeconds?: number
}

export interface BrowseToken {
  kind: 'browse'; platformId: string; platformSessionId: string; conversationId: string; title: string; exp: number
}

export interface DownloadToken extends Omit<BrowseToken, 'kind' | 'title'> {
  kind: 'download'; name: string; media: IMMedia
}

export type MiniAppToken = BrowseToken | DownloadToken
type InputUser = { _: string, userId?: number }
type RequestWebView = { bot: InputUser, peer: Parameters<BridgeSessionState['dialogs']['resolveInputConversation']>[0] }

const BOT_ID = stableId('crossgram:group-files-miniapp')
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self' https://web.telegram.org"

export function registerGroupFilesMiniApp(
  ctx: Context,
  platforms: IMPlatformService,
  resolveSession: (rpc: ServerRpcContext) => Promise<BridgeSessionState>,
  config: GroupFilesMiniAppConfig = {},
): void {
  if (config.enabled === false) return
  const routePath = normalizePath(config.path ?? '/group-files')
  const ttl = clampInt(config.tokenTtlSeconds, 600, 60, 3_600)
  const secret = Buffer.from(config.secret || process.env.CROSSGRAM_GROUP_FILES_SECRET || randomBytes(32).toString('base64url'))
  const publicUrl = resolvePublicUrl(config.publicUrl || routePath, ctx.server.baseUrl)
  const html = renderGroupFilesMiniAppHtml(new URL(publicUrl).pathname)
  const sign = (payload: MiniAppToken) => signGroupFilesMiniAppToken(payload, secret)
  const verify = (token: string | null) => verifyGroupFilesMiniAppToken(token, secret)
  const registerRpc = ctx.mtproto.register.bind(ctx.mtproto) as (
    method: string, handler: (rpc: ServerRpcContext, request: unknown) => unknown,
  ) => unknown

  // Both flags are required: desktop drops attach-menu bots missing `bot_attach_menu`.
  const bot = makeUser({
    id: BOT_ID, bot: true, botAttachMenu: true, attachMenuEnabled: true,
    firstName: '群文件', username: 'crossgram_group_files_bot',
  })
  const attachBot = {
    _: 'attachMenuBot', showInAttachMenu: true, botId: BOT_ID, shortName: '群文件',
    peerTypes: [{ _: 'attachMenuPeerTypeChat' }],
    icons: [{
      _: 'attachMenuBotIcon', name: 'default_static',
      icon: { _: 'documentEmpty', id: Long.fromNumber(stableId('crossgram:group-files-miniapp:icon')) },
    }],
  }

  registerRpc('messages.getAttachMenuBots', async () => ({
    _: 'attachMenuBots', hash: Long.fromNumber(BOT_ID), bots: [attachBot], users: [bot],
  }))
  registerRpc('messages.getAttachMenuBot', async (_rpc, request) => {
    if (!isBot((request as { bot: InputUser }).bot)) throw new RpcError(400, 'BOT_INVALID')
    return { _: 'attachMenuBotsBot', bot: attachBot, users: [bot] }
  })
  registerRpc('messages.toggleBotInAttachMenu', async () => ({ _: 'boolTrue' }))
  registerRpc('messages.requestWebView', async (rpc, request) => {
    const input = request as RequestWebView
    if (!isBot(input.bot)) throw new RpcError(400, 'BOT_INVALID')
    const state = await resolveSession(rpc)
    if (!state.platform.listGroupFiles) throw new RpcError(400, 'GROUP_FILES_UNAVAILABLE')
    const conv = await state.dialogs.resolveInputConversation(input.peer)
    if (conv.kind !== 'group') throw new RpcError(400, 'PEER_ID_INVALID')
    const token = sign({
      kind: 'browse', platformId: state.session.platformId, platformSessionId: state.session.platformSessionId,
      conversationId: conv.id, title: conv.title, exp: unixNow() + ttl,
    })
    const url = new URL(publicUrl)
    url.searchParams.set('token', token)
    return { _: 'webViewResultUrl', fullscreen: true, queryId: Long.fromNumber(stableId(token)), url: url.toString() }
  })

  ctx.server.get(routePath, async (_req, res) => {
    setHeaders(res.headers, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': CSP,
    })
    res.body = html
  })

  ctx.server.get(`${routePath}/api/files`, async (req, res) => {
    const params = new URL(String(req.url), 'http://localhost').searchParams
    const token = verify(params.get('token'))
    if (!token || token.kind !== 'browse') return jsonError(res, 401, 'TOKEN_INVALID')
    const binding = findBinding(platforms, token)
    if (!binding?.platform.listGroupFiles) return jsonError(res, 503, 'GROUP_FILES_UNAVAILABLE')
    const rawLimit = params.get('limit')
    const page = await binding.platform.listGroupFiles(binding.session, { id: token.conversationId }, {
      folderId: params.get('folderId') || undefined,
      cursor: params.get('cursor') || undefined,
      limit: clampInt(rawLimit ? Number(rawLimit) : undefined, 100, 1, 200),
    })
    const items = page.items.map((item) => {
      if (item.type === 'folder') return item
      const { media, ...rest } = item
      return {
        ...rest,
        downloadToken: sign({
          kind: 'download', platformId: token.platformId, platformSessionId: token.platformSessionId,
          conversationId: token.conversationId, name: item.name, media, exp: unixNow() + ttl,
        }),
      }
    })
    res.headers.set('cache-control', 'no-store')
    res.json({ title: token.title, items, nextCursor: page.nextCursor, total: page.total })
  })

  ctx.server.get(`${routePath}/api/download`, async (req, res) => {
    const token = verify(new URL(String(req.url), 'http://localhost').searchParams.get('token'))
    if (!token || token.kind !== 'download') return jsonError(res, 401, 'TOKEN_INVALID')
    const binding = findBinding(platforms, token)
    if (!binding?.platform.downloadMedia) return jsonError(res, 503, 'DOWNLOAD_UNAVAILABLE')
    const range = parseGroupFilesRange(req.headers.get('range'), token.media.size)
    if (range === false) {
      res.status = 416
      res.headers.set('content-range', `bytes */${token.media.size ?? '*'}`)
      return
    }
    const source = binding.platform.downloadMedia(binding.session, token.media, { offset: range?.offset ?? 0, limit: range?.limit })
    res.status = range ? 206 : 200
    setHeaders(res.headers, {
      'content-type': token.media.mimeType ?? 'application/octet-stream',
      'content-disposition': contentDisposition(token.name),
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-store',
      ...(token.media.size !== undefined ? {
        'content-length': String(range ? range.limit : token.media.size),
        ...(range ? { 'content-range': `bytes ${range.offset}-${range.offset + range.limit - 1}/${token.media.size}` } : {}),
      } : {}),
    })
    const iterator = source[Symbol.asyncIterator]()
    res.body = new ReadableStream({
      async pull(c) { const n = await iterator.next(); if (n.done) c.close(); else c.enqueue(n.value) },
      async cancel() { await iterator.return?.() },
    })
  })
}

export function signGroupFilesMiniAppToken(payload: MiniAppToken, secret: Uint8Array): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

export function verifyGroupFilesMiniAppToken(token: string | null, secret: Uint8Array): MiniAppToken | undefined {
  if (!token || token.length > 32_768) return
  const [body, sig, extra] = token.split('.')
  if (!body || !sig || extra) return
  try {
    const expected = createHmac('sha256', secret).update(body).digest()
    const actual = Buffer.from(sig, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as MiniAppToken
    if (!isPlainObject(p) || p.exp < unixNow() || (p.kind !== 'browse' && p.kind !== 'download')) return
    if (p.platformId && p.platformSessionId && p.conversationId) return p
  } catch {}
}

export function parseGroupFilesRange(value: string | null, size: number | undefined): { offset: number, limit: number } | undefined | false {
  if (!value) return
  const match = /^bytes=(\d+)-(\d*)$/.exec(value.trim())
  if (!match) return false
  const offset = Number(match[1])
  if (!Number.isSafeInteger(offset) || (size !== undefined && offset >= size)) return false
  const reqEnd = match[2] ? Number(match[2]) : size === undefined ? offset + 1024 * 1024 - 1 : size - 1
  if (!Number.isSafeInteger(reqEnd) || reqEnd < offset) return false
  const end = size === undefined ? reqEnd : Math.min(reqEnd, size - 1)
  return { offset, limit: end - offset + 1 }
}

const findBinding = (platforms: IMPlatformService, t: Pick<BrowseToken, 'platformId' | 'platformSessionId'>) =>
  platforms.sessions.find((b) => b.session.platformId === t.platformId && b.session.platformSessionId === t.platformSessionId)
const isBot = (bot: InputUser) => bot._ === 'inputUser' && bot.userId === BOT_ID
const normalizePath = (value: string) => `/${value}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/group-files'
const jsStr = (value: string) => JSON.stringify(value).replace(/</g, '\\u003c')
const setHeaders = (headers: Headers, entries: Record<string, string>) => { for (const [k, v] of Object.entries(entries)) headers.set(k, v) }
const jsonError = (res: { status: number, json(value: unknown): void }, status: number, error: string) => { res.status = status; res.json({ error }) }
const contentDisposition = (name: string) =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download'}"; filename*=UTF-8''${encodeURIComponent(name)}`

function resolvePublicUrl(value: string, baseUrl: string | URL): string {
  const url = new URL(value, baseUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('groupFilesMiniApp.publicUrl must use HTTP or HTTPS')
  return url.toString()
}

export function renderGroupFilesMiniAppHtml(basePath = '/group-files'): string {
  const base = `/${basePath}`.replace(/\/+/g, '/').replace(/\/$/, '')
  return String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>群文件</title><script src="https://telegram.org/js/telegram-web-app.js"></script><style>:root{color-scheme:light dark;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--tg-theme-bg-color,#f4f5f7);color:var(--tg-theme-text-color,#17191c)}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--tg-theme-bg-color,#f4f5f7)}header{position:sticky;top:0;z-index:3;padding:calc(12px + env(safe-area-inset-top)) 16px 12px;background:color-mix(in srgb,var(--tg-theme-bg-color,#fff) 92%,transparent);backdrop-filter:blur(18px);border-bottom:1px solid color-mix(in srgb,var(--tg-theme-hint-color,#999) 20%,transparent)}.titlebar{display:flex;align-items:center;gap:10px}.back{border:0;background:transparent;color:var(--tg-theme-link-color,#2481cc);font-size:22px;padding:4px 8px;visibility:hidden}.title{font-weight:720;font-size:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.crumb{font-size:12px;color:var(--tg-theme-hint-color,#707579);margin:4px 0 0 46px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.search{display:flex;margin-top:12px;background:var(--tg-theme-secondary-bg-color,#e9ebee);border-radius:12px;padding:9px 12px;gap:8px}.search input{width:100%;border:0;outline:0;background:transparent;color:inherit;font-size:15px}.list{padding:10px 12px 28px}.item{display:grid;grid-template-columns:48px minmax(0,1fr) auto;gap:12px;align-items:center;padding:11px 12px;margin-bottom:8px;border-radius:16px;background:var(--tg-theme-secondary-bg-color,#fff);box-shadow:0 1px 2px rgba(0,0,0,.04);cursor:pointer}.icon{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;font-size:24px;background:color-mix(in srgb,var(--tg-theme-button-color,#2481cc) 14%,transparent)}.folder .icon{background:color-mix(in srgb,#f2b134 20%,transparent)}.name{font-size:15px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.meta{font-size:12px;color:var(--tg-theme-hint-color,#707579);margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.arrow{color:var(--tg-theme-hint-color,#999);font-size:20px}.state{text-align:center;color:var(--tg-theme-hint-color,#707579);padding:56px 24px}.more{display:block;margin:12px auto;border:0;border-radius:12px;padding:10px 18px;background:var(--tg-theme-button-color,#2481cc);color:var(--tg-theme-button-text-color,#fff);font-weight:650}.hidden{display:none!important}</style></head><body><header><div class="titlebar"><button class="back" id="back">‹</button><div class="title" id="title">群文件</div></div><div class="crumb" id="crumb">根目录</div><label class="search">⌕<input id="search" placeholder="搜索当前文件夹"></label></header><main class="list" id="list"><div class="state">正在加载群文件…</div></main><button class="more hidden" id="more">加载更多</button><script>
const token=new URL(location.href).searchParams.get('token'),filesUrl=${jsStr(`${base}/api/files`)},downloadUrl=${jsStr(`${base}/api/download`)},list=document.querySelector('#list'),more=document.querySelector('#more'),back=document.querySelector('#back'),title=document.querySelector('#title'),crumb=document.querySelector('#crumb'),search=document.querySelector('#search');let stack=[],items=[],cursor;const tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();
const size=n=>{if(!Number.isFinite(n)||n<=0)return'0 B';const u=['B','KB','MB','GB','TB'],i=Math.min(u.length-1,Math.floor(Math.log(n)/Math.log(1024)));return(n/1024**i).toFixed(i?1:0)+' '+u[i]},date=n=>n?new Date(n*1000).toLocaleDateString():'',esc=v=>{const d=document.createElement('div');d.textContent=v??'';return d.innerHTML};
function render(){const q=search.value.trim().toLocaleLowerCase(),visible=items.filter(x=>!q||x.name.toLocaleLowerCase().includes(q));list.innerHTML=visible.length?visible.map(x=>x.type==='folder'?'<article class="item folder" data-folder="'+esc(x.id)+'"><div class="icon">📁</div><div><div class="name">'+esc(x.name)+'</div><div class="meta">'+(x.fileCount??0)+' 个文件</div></div><div class="arrow">›</div></article>':'<article class="item" data-download="'+esc(x.downloadToken)+'"><div class="icon">'+(/\.(png|jpe?g|gif|webp)$/i.test(x.name)?'🖼️':'📄')+'</div><div><div class="name">'+esc(x.name)+'</div><div class="meta">'+size(x.size)+' · '+esc(x.uploaderName||x.uploaderId||'未知')+' · '+date(x.uploadTime)+'</div></div><div class="arrow">↓</div></article>').join(''):'<div class="state">这个文件夹里没有匹配的文件</div>';list.querySelectorAll('[data-folder]').forEach(el=>el.onclick=()=>nav(stack.concat({id:el.dataset.folder,name:el.querySelector('.name').textContent})));list.querySelectorAll('[data-download]').forEach(el=>el.onclick=()=>{const u=new URL(downloadUrl,location.origin);u.searchParams.set('token',el.dataset.download);location.href=u});more.classList.toggle('hidden',!cursor)}
async function load(append=false){if(!token){list.innerHTML='<div class="state">链接无效或已过期</div>';return}if(!append)list.innerHTML='<div class="state">正在加载群文件…</div>';const folder=stack.at(-1)?.id,u=new URL(filesUrl,location.origin);u.searchParams.set('token',token);if(folder)u.searchParams.set('folderId',folder);if(append&&cursor)u.searchParams.set('cursor',cursor);try{const r=await fetch(u),data=await r.json();if(!r.ok)throw new Error(data.error||'加载失败');title.textContent=data.title||'群文件';items=append?items.concat(data.items):data.items;cursor=data.nextCursor;render()}catch(e){list.innerHTML='<div class="state">'+esc(e.message)+'<br><br><button class="more" onclick="load(false)">重试</button></div>'}}
function nav(next){stack=next;items=[];cursor=undefined;crumb.textContent=['根目录',...stack.map(x=>x.name)].join(' / ');back.style.visibility=stack.length?'visible':'hidden';search.value='';load(false)}
back.onclick=()=>{if(stack.length)nav(stack.slice(0,-1))};search.oninput=render;more.onclick=()=>load(true);load(false);
</script></body></html>`
}

export const GROUP_FILES_MINI_APP_HTML = renderGroupFilesMiniAppHtml()
