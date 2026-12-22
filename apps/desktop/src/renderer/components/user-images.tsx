import { memo, useCallback } from 'react'
import type {
  Message,
  UserImage,
  UserImageRequest,
} from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { vela } from '../vela.ts'
import { ImagePreview } from './image-preview.tsx'
import { styles } from './message-styles.ts'

function Preview({
  image,
  sessionId,
  messageId,
  index,
}: UserImageRequest & { image: UserImage }) {
  const { t } = useI18n()
  const draftPreview = image.source === 'draft' ? image.preview : undefined
  const previewLoad = useCallback(
    () =>
      draftPreview !== undefined
        ? Promise.resolve(draftPreview)
        : vela.readUserImage({
            sessionId,
            messageId,
            index,
            thumbnail: true,
          }),
    [draftPreview, sessionId, messageId, index],
  )
  const load = useCallback(
    () =>
      draftPreview !== undefined
        ? Promise.resolve(draftPreview)
        : vela.readUserImage({ sessionId, messageId, index }),
    [draftPreview, sessionId, messageId, index],
  )
  return (
    <ImagePreview
      name={image.name}
      maxWidth={176}
      initialSrc={draftPreview}
      retained={image.source === 'retained'}
      missing={
        image.source === 'original'
          ? t('chat.image.originalUnavailable')
          : t('chat.image.unavailable')
      }
      previewLoad={previewLoad}
      load={load}
    />
  )
}

export const UserImages = memo(function UserImages({
  message,
}: {
  message: Message
}) {
  if (!message.images?.length) return null
  return (
    <span
      className={styles.previews}
      data-caption={message.text ? true : undefined}
    >
      {message.images.map((image, index) => (
        <Preview
          key={JSON.stringify([
            message.sessionId,
            message.id,
            index,
            image.source,
          ])}
          image={image}
          index={index}
          messageId={message.id}
          sessionId={message.sessionId}
        />
      ))}
    </span>
  )
})
