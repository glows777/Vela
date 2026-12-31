/**
 * Compatibility facade re-exporting `.jsonl.zst` transcript readers from the
 * unified `transcript-store/zstd.ts` layer.
 */

export {
  isZstdTranscriptPath,
  MAX_ZSTD_COMPRESSED_BYTES,
  MAX_ZSTD_DECOMPRESSED_BYTES,
  REMOTE_MAX_ZSTD_COMPRESSED_BYTES,
  REMOTE_READ_ZSTD_SCRIPT,
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptLines,
} from './transcript-store/zstd.ts'
