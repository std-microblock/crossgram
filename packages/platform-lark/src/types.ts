import { toUnixSeconds, unixNow } from '@mtproto-relay/bridge'

export interface LarkIdSet {
  open_id?: string
  union_id?: string
  user_id?: string
}

/** Lark 媒体定位器：下载走 `im/v1/messages/{message_id}/resources/{file_key}`，或 CDN 直链 `url`。 */
export interface LarkMediaLocator {
  messageId?: string
  fileKey?: string
  type?: 'image' | 'file'
  url?: string
}

export interface LarkTokenResponse {
  access_token: string
  expires_in: number
  refresh_token: string
  refresh_token_expires_in: number
  token_type?: string
}

export interface LarkUserInfo {
  open_id: string
  union_id?: string
  name?: string
  en_name?: string
  avatar_url?: string
}

export interface LarkChat {
  chat_id: string
  name?: string
  avatar?: string
  owner_id?: string
  chat_type?: 'p2p' | 'group'
  chat_mode?: string
  member_count?: number
  external?: boolean
}

export interface LarkMessageSender {
  sender_id?: LarkIdSet
  /** REST 列表接口的 sender 形状。 */
  id?: string
  id_type?: string
  sender_type?: string
}

export interface LarkMention {
  key: string
  id?: LarkIdSet
  name?: string
}

/** 事件与 REST 共用的消息形状；`messageType` 统一事件 message_type 与 REST msg_type。 */
export interface LarkMessage {
  message_id: string
  chat_id: string
  chat_type?: 'p2p' | 'group'
  messageType: string
  content: string
  body?: { content?: string }
  create_time: string
  root_id?: string
  parent_id?: string
  deleted?: boolean
  sender: LarkMessageSender
  mentions?: LarkMention[]
}

export interface LarkMessageReceiveEvent {
  event_id?: string
  sender: LarkMessageSender
  message: {
    message_id: string
    root_id?: string
    parent_id?: string
    thread_id?: string
    create_time?: string
    chat_id: string
    chat_type?: 'p2p' | 'group'
    message_type: string
    content: string
    mentions?: LarkMention[]
  }
}

export interface LarkMessageRecalledEvent {
  event_id?: string
  message_id: string
  chat_id: string
  operator_id?: LarkIdSet
  recall_time?: string
}

export function larkSenderOpenId(sender: LarkMessageSender): string | undefined {
  return sender.sender_id?.open_id ?? sender.id
}

/** 统一 REST（毫秒）与事件（秒）的 create_time；无效或非正值回退 `fallback`。 */
export function larkMessageTimestamp(createTime: string | undefined, fallback = unixNow()): number {
  const ts = toUnixSeconds(createTime, 0)
  return ts > 0 ? ts : fallback
}
