import 'cordis'
import type {} from '@cordisjs/plugin-server'
import type {} from '@cordisjs/plugin-timer'
import type {} from 'cordis-webui-react'
import type {
  ActivePlatformSession,
  IMPlatformService,
  PlatformRegistryEvent,
  PlatformSessionEvent,
} from './platform-service.js'
import type { CommittedPlatformEvent } from './platform-subscriptions.js'
import type { IMPlatform, PlatformSession } from './platform.js'
import type { IMStickerService } from './sticker-provider.js'
import type { TelegramResourceService } from './resource-provider.js'
import type { SystemPeerService } from './system-peer.js'
import type { MtprotoBridgeService } from './session-service.js'
import type { BridgeManagementService } from './management-service.js'
import type {
  MessageProjectionInput,
  MessageProjectionPipeline,
  MessageProjectionResult,
} from './projection/pipeline.js'
import type { CardThumbnailService } from './card-thumbnail.js'
import type { SpeechTranscriptionInput, SpeechTranscriptionResult } from './speech.js'

declare module 'cordis' {
  interface Context {
    imPlatform: IMPlatformService
    imSticker: IMStickerService
    telegramResource: TelegramResourceService
    systemPeer: SystemPeerService
    mtprotoBridge: MtprotoBridgeService
    bridgeManagement: BridgeManagementService
    messageProjection: MessageProjectionPipeline
    cardThumbnail: CardThumbnailService
  }

  interface Events {
    'im-platform/change'(
      event: PlatformRegistryEvent,
      registrationId: string,
      platform: IMPlatform,
    ): void
    'im-platform/session'(event: PlatformSessionEvent, binding: ActivePlatformSession): void
    'im-platform/event-committed'(session: PlatformSession, event: CommittedPlatformEvent): void
    'im-sticker/change'(): void
    'system-peer/change'(): void
    'bridge/message/project'(
      input: MessageProjectionInput,
      next: () => MessageProjectionResult | Promise<MessageProjectionResult>,
    ): MessageProjectionResult | Promise<MessageProjectionResult>
    'bridge/speech/transcribe'(
      input: SpeechTranscriptionInput,
      next: () => SpeechTranscriptionResult | undefined | Promise<SpeechTranscriptionResult | undefined>,
    ): SpeechTranscriptionResult | undefined | Promise<SpeechTranscriptionResult | undefined>
  }
}
