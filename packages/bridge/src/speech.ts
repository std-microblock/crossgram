import type { IMConversation, IMMedia, IMMessage, IMPlatform, PlatformSession } from './platform.js'

export interface SpeechTranscriptionInput<TMediaLocator = unknown> {
  platform: IMPlatform<TMediaLocator>
  session: PlatformSession
  conversation?: IMConversation<TMediaLocator>
  message?: IMMessage<TMediaLocator>
  media: IMMedia<TMediaLocator>
  language?: string
  automatic?: boolean
  signal?: AbortSignal
}

export interface SpeechTranscriptionResult {
  text: string
  language?: string
  confidence?: number
  provider?: string
}
