export interface MatrixWhoAmI {
  user_id: string
}

export interface MatrixProfile {
  displayname?: string
  avatar_url?: string
}

export interface MatrixEvent<T = Record<string, unknown>> {
  type: string
  event_id?: string
  sender?: string
  origin_server_ts?: number
  state_key?: string
  redacts?: string
  content: T
}

export interface MatrixRoomMemberContent extends MatrixProfile {
  membership?: 'invite' | 'join' | 'knock' | 'leave' | 'ban'
}

export interface MatrixThumbnailInfo {
  mimetype?: string
  size?: number
  w?: number
  h?: number
}

export interface MatrixRoomMessageContent {
  msgtype?: string
  body?: string
  url?: string
  file?: { url?: string }
  filename?: string
  info?: MatrixThumbnailInfo & {
    duration?: number
    thumbnail_url?: string
    thumbnail_info?: MatrixThumbnailInfo
  }
  'm.relates_to'?: {
    rel_type?: string
    event_id?: string
    'm.in_reply_to'?: { event_id?: string }
  }
  'm.new_content'?: MatrixRoomMessageContent
  'm.mentions'?: {
    user_ids?: string[]
    room?: boolean
  }
}

export interface MatrixSyncResponse {
  next_batch: string
  rooms?: { join?: Record<string, MatrixJoinedRoom> }
  account_data?: { events?: MatrixEvent[] }
}

export interface MatrixJoinedRoom {
  state?: { events?: MatrixEvent[] }
  timeline?: { events?: MatrixEvent[] }
  ephemeral?: { events?: MatrixEvent[] }
  account_data?: { events?: MatrixEvent[] }
  unread_notifications?: { notification_count?: number, highlight_count?: number }
  summary?: {
    'm.heroes'?: string[]
    'm.joined_member_count'?: number
  }
}

export interface MatrixMessagesResponse {
  start?: string
  end?: string
  chunk: MatrixEvent[]
  state?: MatrixEvent[]
}

export interface MatrixEventContextResponse {
  start?: string
  end?: string
}

export interface MatrixMembersResponse {
  chunk: MatrixEvent<MatrixRoomMemberContent>[]
}

export type MatrixDirectAccountData = Record<string, string[]>

export interface MatrixMediaLocator {
  mxc: string
  thumbnailMxc?: string
}
