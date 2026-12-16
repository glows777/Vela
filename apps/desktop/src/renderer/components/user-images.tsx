import type {
  Message,
  UserImage,
  UserImageRequest,
} from '../../shared/bridge.ts'
import { vela } from '../vela.ts'
import { ImagePreview } from './image-preview.tsx'
import { styles } from './message-styles.ts'

function Preview({
  image,
  sessionId,
  messageId,
  index,
}: UserImageRequest & { image: UserImage }) {
  return (
    <ImagePreview
      name={image.name}
      maxWidth={176}
      initialSrc={image.source === 'draft' ? image.preview : undefined}
      retained={image.source === 'retained'}
      missing={
        image.source === 'original'
          ? 'Original image unavailable'
          : 'Image unavailable'
      }
      previewLoad={
        image.source === 'draft'
          ? async () => image.preview
          : () =>
              vela.readUserImage({
                sessionId,
                messageId,
                index,
                thumbnail: true,
              })
      }
      load={
        image.source === 'draft'
          ? async () => image.preview
          : () => vela.readUserImage({ sessionId, messageId, index })
      }
    />
  )
}

export function UserImages({ message }: { message: Message }) {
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
}
