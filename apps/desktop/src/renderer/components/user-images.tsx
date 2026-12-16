import { useEffect, useRef, useState } from 'react'
import type {
  Message,
  UserImage,
  UserImageRequest,
} from '../../shared/bridge.ts'
import { vela } from '../vela.ts'
import styles from './message.module.css'

function Preview({
  image,
  sessionId,
  messageId,
  index,
}: UserImageRequest & { image: UserImage }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState<string | null | undefined>(
    image.source === 'draft' ? image.preview : undefined,
  )
  useEffect(() => {
    if (image.source === 'draft' || src !== undefined) return
    let active = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      void vela.readUserImage({ sessionId, messageId, index }).then(
        (url) => {
          if (active) setSrc(url ?? null)
        },
        () => {
          if (active) setSrc(null)
        },
      )
    })
    observer.observe(ref.current!)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [image.source, sessionId, messageId, index, src])
  return (
    <span className={styles.preview} ref={ref}>
      {src ? (
        <img
          src={src}
          alt={image.name}
          decoding="async"
          onError={() => setSrc(null)}
        />
      ) : src === null ? (
        <span role="status">
          {image.source === 'original'
            ? 'Original image unavailable'
            : 'Image unavailable'}
          {image.source !== 'draft' && (
            <button type="button" onClick={() => setSrc(undefined)}>
              Retry
            </button>
          )}
        </span>
      ) : (
        <span>Loading image…</span>
      )}
      {image.source === 'retained' && src && <small>Retained version</small>}
    </span>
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
