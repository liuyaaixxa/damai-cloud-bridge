import { createHash } from 'node:crypto'
import { postBridge, uploadArtifact, type BridgeAuth } from './cloud-client.ts'
import { parseArtifactsRes, type ArtifactsRes } from './schema.ts'

export async function uploadTaskArtifact(input: {
  origin: string
  taskId: string
  auth: BridgeAuth
  kind: 'image' | 'markdown' | 'pdf' | 'other'
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'text/markdown' | 'application/pdf'
  title: string
  bytes: Uint8Array
  filename: string
  contentMd?: string
}): Promise<ArtifactsRes> {
  const sha256 = createHash('sha256').update(input.bytes).digest('hex')
  const initBody: Record<string, unknown> = {
    op: 'init',
    claimEpoch: input.auth.claimEpoch,
    kind: input.kind,
    mime: input.mime,
    sizeBytes: input.bytes.byteLength,
    sha256,
    title: input.title
  }
  if (typeof input.contentMd === 'string' && input.contentMd.length > 0) {
    initBody.meta = { contentMd: input.contentMd }
  }
  const init = parseArtifactsRes(
    await postBridge(
      input.origin,
      `/api/bridge/tasks/${input.taskId}/artifacts`,
      initBody,
      input.auth
    )
  )
  if (init.upload) {
    parseArtifactsRes(
      await uploadArtifact(input.origin, input.taskId, input.auth, {
        artifactId: init.artifactId,
        claimEpoch: input.auth.claimEpoch ?? 0,
        bytes: input.bytes,
        mime: input.mime,
        filename: input.filename
      })
    )
  }
  return parseArtifactsRes(
    await postBridge(
      input.origin,
      `/api/bridge/tasks/${input.taskId}/artifacts`,
      { op: 'finalize', claimEpoch: input.auth.claimEpoch, artifactId: init.artifactId },
      input.auth
    )
  )
}
