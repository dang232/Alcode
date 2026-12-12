export type WorkspaceMetadataErrorCode =
  | "workspace_metadata_not_found"
  | "workspace_metadata_exists"
  | "invalid_workspace_metadata"
  | "invalid_workspace_metadata_transition"

export class WorkspaceMetadataError extends Error {
  constructor(message: string, public readonly code: WorkspaceMetadataErrorCode) {
    super(message)
    this.name = "WorkspaceMetadataError"
  }
}

export class InvalidWorkspaceMetadataTransitionError extends WorkspaceMetadataError {
  constructor(message: string) {
    super(message, "invalid_workspace_metadata_transition")
    this.name = "InvalidWorkspaceMetadataTransitionError"
  }
}

export type WorkspaceRecordErrorCode =
  | "workspace_record_not_found"
  | "invalid_workspace_record"
  | "invalid_workspace_record_id"
  | "workspace_record_conflict"

export class WorkspaceRecordError extends Error {
  constructor(message: string, public readonly code: WorkspaceRecordErrorCode) {
    super(message)
    this.name = "WorkspaceRecordError"
  }
}

export class WorkspaceRecordConflictError extends WorkspaceRecordError {
  constructor(message: string) {
    super(message, "workspace_record_conflict")
    this.name = "WorkspaceRecordConflictError"
  }
}

export class WorkspaceRunAnchorError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkspaceRunAnchorError"
  }
}
