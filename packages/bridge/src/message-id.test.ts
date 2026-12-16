import { describe, expect, it } from 'vitest'
import {
  clampedTimestampMessageIdBucket, initialTimestampMessageIdEpoch,
  messageNativeSequence, messageReplyNativeSequence,
  qqMessageSequenceFromMetadata, qqReplySequenceFromMetadata,
  TIMESTAMP_MESSAGE_ID_INITIAL_SECOND, TIMESTAMP_MESSAGE_ID_MAX_SECOND, TIMESTAMP_MESSAGE_ID_SLOTS,
} from './message-id.js'

describe('timestamp Telegram message ID encoding', () => {
  it('reserves sixteen IDs for every second', () => {
    const epoch = 1_700_000_000
    const first = clampedTimestampMessageIdBucket(epoch, epoch + 1)
    expect(first).toBe(16)
    expect(Array.from({ length: TIMESTAMP_MESSAGE_ID_SLOTS }, (_, slot) => first + slot))
      .toEqual(Array.from({ length: 16 }, (_, slot) => 16 + slot))
  })

  it('centers the first message and covers more than four years', () => {
    const timestamp = 1_800_000_000
    const epoch = initialTimestampMessageIdEpoch(timestamp)
    expect(clampedTimestampMessageIdBucket(epoch, timestamp)).toBe(0x40000000)
    expect(timestamp - epoch).toBe(TIMESTAMP_MESSAGE_ID_INITIAL_SECOND)
    expect(TIMESTAMP_MESSAGE_ID_MAX_SECOND).toBeGreaterThan(4 * 365 * 24 * 60 * 60)
  })

  it('parses native and legacy QQ sequences and rejects lossy or invalid values', () => {
    expect(qqMessageSequenceFromMetadata({ qqMsgSeq: '5850634' })).toBe(5_850_634)
    expect(qqMessageSequenceFromMetadata({ qqMsgSeq: 5_850_634 })).toBe(5_850_634)
    expect(qqMessageSequenceFromMetadata({ qqMsgSeq: '005850634' })).toBeUndefined()
    expect(qqMessageSequenceFromMetadata({ qqMsgSeq: 'opaque' })).toBeUndefined()
    expect(qqReplySequenceFromMetadata({ qqMsgSeq: '2', qqReplyToMsgSeq: '1' })).toBe(1)
    expect(qqReplySequenceFromMetadata({ qqMsgSeq: '2', telegramReplyToMessageId: 1 })).toBe(1)
    expect(messageNativeSequence({ nativeSequence: '99', metadata: { qqMsgSeq: '42' } })).toBe(99)
    expect(messageNativeSequence({ metadata: { qqMsgSeq: '42' } })).toBe(42)
    expect(messageReplyNativeSequence({ replyToNativeSequence: 7, metadata: { qqReplyToMsgSeq: '5' } })).toBe(7)
    expect(messageReplyNativeSequence({ metadata: { qqReplyToMsgSeq: '5' } })).toBe(5)
  })

  it('clamps long-lived conversations to the nearest representable bucket', () => {
    const epoch = 1_700_000_000
    expect(clampedTimestampMessageIdBucket(epoch, epoch)).toBe(TIMESTAMP_MESSAGE_ID_SLOTS)
    expect(clampedTimestampMessageIdBucket(epoch, epoch - 1)).toBe(TIMESTAMP_MESSAGE_ID_SLOTS)
    expect(clampedTimestampMessageIdBucket(
      epoch,
      epoch + TIMESTAMP_MESSAGE_ID_MAX_SECOND + 1,
    )).toBe(TIMESTAMP_MESSAGE_ID_MAX_SECOND * TIMESTAMP_MESSAGE_ID_SLOTS)
    expect(() => clampedTimestampMessageIdBucket(epoch, Number.NaN)).toThrow('safe integer')
  })
})
