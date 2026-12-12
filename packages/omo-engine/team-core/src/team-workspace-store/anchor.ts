import * as z from "zod"

import type { RuntimeState } from "../types"
import { WorkspaceRunAnchorError } from "./errors"
import {
  WorkspaceRunAnchorPatchSchema,
  WorkspaceRunAnchorSchema,
  type WorkspaceRunAnchor,
  type WorkspaceRunAnchorPatch,
} from "./schemas"

const WorkspaceRunMetadataEnvelopeSchema = z.looseObject({
  alcode: z.unknown().optional(),
})

const WorkspaceAlcodeNamespaceSchema = z.looseObject({
  workspaceRun: z.unknown().optional(),
})

export type WorkspaceRunAnchorMetadataInput = z.input<typeof WorkspaceRunMetadataEnvelopeSchema>

/**
 * The anchor session only carries a pointer: teamRunId, the runtime status and
 * when that pointer was written. Run bodies, members and messages stay in the
 * team-core runtime directory.
 */
export function buildWorkspaceRunAnchor(runtimeState: RuntimeState, updatedAt = Date.now()): WorkspaceRunAnchor {
  return WorkspaceRunAnchorSchema.parse({
    teamRunId: runtimeState.teamRunId,
    status: runtimeState.status,
    updatedAt,
  })
}

/** Missing anchor -> null. A present but malformed anchor fails visibly. */
export function readWorkspaceRunAnchor(metadata: WorkspaceRunAnchorMetadataInput): WorkspaceRunAnchor | null {
  const parsedMetadata = WorkspaceRunMetadataEnvelopeSchema.safeParse(metadata)
  if (!parsedMetadata.success) return null

  const rawNamespace = parsedMetadata.data.alcode
  if (rawNamespace === undefined || rawNamespace === null) return null

  const parsedNamespace = WorkspaceAlcodeNamespaceSchema.safeParse(rawNamespace)
  if (!parsedNamespace.success) return null

  const rawAnchor = parsedNamespace.data.workspaceRun
  if (rawAnchor === undefined || rawAnchor === null) return null

  const parsedAnchor = WorkspaceRunAnchorSchema.safeParse(rawAnchor)
  if (!parsedAnchor.success) {
    throw new WorkspaceRunAnchorError(
      `metadata.alcode.workspaceRun invalid: ${parsedAnchor.error.message}`,
    )
  }
  return parsedAnchor.data
}

/** RFC 7386 merge patch for setting or clearing the anchor pointer. */
export function workspaceRunAnchorPatch(anchor: WorkspaceRunAnchor | null): WorkspaceRunAnchorPatch {
  return WorkspaceRunAnchorPatchSchema.parse({
    alcode: {
      workspaceRun: anchor,
    },
  })
}
