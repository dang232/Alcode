// Immutable, run-scoped non-code artifacts for the Agent Workspace.
//
// One artifact version is one `Artifact` from `contracts.js`; the task-8 shape
// is the persisted metadata, not a second record format. Metadata lives under
// `<dataDir>/agent-workspace/artifacts/<teamRunId>/versions/<artifactId>.json`
// and the exact bytes live once, content-addressed, under
// `<teamRunId>/blobs/<sha256>`. Version metadata is append-only: a write never
// replaces an existing version, and `restore` appends a new version instead of
// rewriting history.
//
// The store is deliberately content-oriented: callers pass bytes, never a
// filesystem path. A model-supplied filename is display metadata and is
// rejected when it is absolute or carries a path separator, so it cannot
// become a storage path. The run record never carries bytes; it references an
// artifact by `artifactId` + `contentHash` (see `toArtifactWorkspaceRef`).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { writeFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { ArtifactSchema } from './contracts.js';

const STORE_DIR_NAME = path.join('agent-workspace', 'artifacts');
const VERSIONS_DIR_NAME = 'versions';
const BLOBS_DIR_NAME = 'blobs';
const LOCK_FILE_NAME = '.artifacts.lock';
const METADATA_SUFFIX = '.json';
const DEFAULT_MEDIA_TYPE = 'application/octet-stream';

// Mirrors `IdSchema`/`WorkspaceRecordIdSchema`; a namespace segment may not
// contain separators.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:\s*;\s*[A-Za-z0-9-]+=[^;\s]+)*$/;
const CONTENT_HASH = /^[a-f0-9]{64}$/;

const TeamRunIdSchema = z.string().trim().uuid();
const SafeIdSchema = z.string().trim().min(1).max(128).regex(SAFE_ID);
const FilenameSchema = z.string().trim().min(1).max(255);
const MediaTypeSchema = z.string().trim().min(1).max(255);
const ContentSchema = z.union([z.string(), z.instanceof(Uint8Array)]);
const ContentHashSchema = z.string().regex(CONTENT_HASH);

export const ARTIFACT_STORE_ERROR_CODES = Object.freeze({
  invalidNamespace: 'invalid_artifact_namespace',
  invalidId: 'invalid_artifact_id',
  invalidPath: 'invalid_artifact_path',
  invalidContent: 'invalid_artifact_content',
  invalidMediaType: 'invalid_artifact_media_type',
  invalidMetadata: 'invalid_artifact_metadata',
  corruptMetadata: 'corrupt_artifact_metadata',
  corruptContent: 'corrupt_artifact_content',
  contentMissing: 'artifact_content_missing',
  notFound: 'artifact_not_found',
  conflict: 'artifact_conflict',
  taskMismatch: 'artifact_task_mismatch',
  refMismatch: 'artifact_ref_mismatch',
  storeLocked: 'artifact_store_locked',
});

export class ArtifactStoreError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'ArtifactStoreError';
    this.code = code;
  }
}

const valueTag = (value) => Object.prototype.toString.call(value);

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const fail = (code, message, options) => {
  throw new ArtifactStoreError(message, code, options);
};

function parseWith(schema, value, code, label) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    fail(code, `${label} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

function requireObject(value, label) {
  if (valueTag(value) !== '[object Object]') {
    fail(ARTIFACT_STORE_ERROR_CODES.invalidNamespace, `${label} must be an object`);
  }
  return value;
}

function normalizeContent(value) {
  const parsed = ContentSchema.safeParse(value);
  if (!parsed.success) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.invalidContent,
      'artifact content must be a string or a Uint8Array',
    );
  }
  return parsed.data instanceof Uint8Array
    ? Buffer.from(parsed.data)
    : Buffer.from(parsed.data, 'utf8');
}

/** SHA-256 of the exact stored bytes. */
export function artifactContentHash(content) {
  return createHash('sha256').update(normalizeContent(content)).digest('hex');
}

function normalizeFilename(value) {
  const filename = parseWith(
    FilenameSchema,
    value,
    ARTIFACT_STORE_ERROR_CODES.invalidPath,
    'artifact filename',
  );
  const pathLike = path.win32.isAbsolute(filename)
    || path.posix.isAbsolute(filename)
    || /^[A-Za-z]:/.test(filename)
    || filename.includes('/')
    || filename.includes('\\')
    || filename === '.'
    || filename === '..'
    || CONTROL_CHARACTER.test(filename);
  if (pathLike) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.invalidPath,
      `artifact filename must be one plain file name, not a path: ${filename}`,
    );
  }
  return filename;
}

function normalizeMediaType(value) {
  const mediaType = value === undefined
    ? DEFAULT_MEDIA_TYPE
    : parseWith(
      MediaTypeSchema,
      value,
      ARTIFACT_STORE_ERROR_CODES.invalidMediaType,
      'artifact media type',
    );
  if (!MEDIA_TYPE.test(mediaType)) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.invalidMediaType,
      `artifact media type is not a valid type/subtype: ${mediaType}`,
    );
  }
  return mediaType;
}

function normalizeProvenance(value) {
  if (value === undefined) return { createdBy: 'agent', sourceRefs: [] };
  if (valueTag(value) !== '[object Object]') {
    fail(ARTIFACT_STORE_ERROR_CODES.invalidMetadata, 'artifact provenance must be an object');
  }
  const provenance = {
    createdBy: value.createdBy === undefined ? 'agent' : value.createdBy,
    sourceRefs: value.sourceRefs === undefined ? [] : value.sourceRefs,
  };
  if (value.instanceId !== undefined) provenance.instanceId = value.instanceId;
  if (value.definitionSnapshotId !== undefined) provenance.definitionSnapshotId = value.definitionSnapshotId;
  if (value.calculation !== undefined) provenance.calculation = value.calculation;
  return provenance;
}

function deepFreeze(value) {
  const tag = valueTag(value);
  if (value !== null && (tag === '[object Object]' || Array.isArray(value))) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function parseArtifactRecord(content, teamRunId, artifactId) {
  let raw;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.corruptMetadata,
      `artifact metadata ${teamRunId}/${artifactId} is not valid JSON`,
      { cause: error },
    );
  }

  const parsed = ArtifactSchema.safeParse(raw);
  if (!parsed.success) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.corruptMetadata,
      `artifact metadata ${teamRunId}/${artifactId} does not match the contract: ${parsed.error.message}`,
    );
  }
  if (parsed.data.teamRunId !== teamRunId || parsed.data.artifactId !== artifactId) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.corruptMetadata,
      `artifact metadata ${teamRunId}/${artifactId} does not match its file identity`,
    );
  }
  return deepFreeze(parsed.data);
}

function parseArtifactObject(value, label) {
  const parsed = ArtifactSchema.safeParse(value);
  if (!parsed.success) {
    fail(
      ARTIFACT_STORE_ERROR_CODES.invalidMetadata,
      `${label} is not a valid artifact: ${parsed.error.message}`,
    );
  }
  return deepFreeze(parsed.data);
}

function buildArtifactRecord(input) {
  const artifactId = input.artifactId;
  const record = {
    version: 1,
    artifactId,
    teamRunId: input.teamRunId,
    taskId: input.taskId,
    versionNumber: input.versionNumber,
    contentHash: input.contentHash,
    mediaType: input.mediaType,
    byteSize: input.content.length,
    filename: input.filename,
    provenance: input.provenance,
    createdAt: input.createdAt,
  };
  return parseArtifactObject(record, `artifact ${input.teamRunId}/${input.taskId}/${input.filename}`);
}

function deriveArtifactId(input) {
  return `artifact-${createHash('sha256')
    .update([input.teamRunId, input.taskId, input.filename, String(input.versionNumber), input.contentHash].join('\n'))
    .digest('hex')
    .slice(0, 32)}`;
}

function nextVersionNumber(artifacts, taskId, filename) {
  let highest = 0;
  for (const artifact of artifacts) {
    if (artifact.taskId === taskId && artifact.filename === filename) {
      highest = Math.max(highest, artifact.versionNumber);
    }
  }
  return highest + 1;
}

/**
 * The run record reference shape from task-7 `WorkspaceRefSchema`: the bytes
 * stay in the store, the record keeps the immutable id and hash.
 */
export function toArtifactWorkspaceRef(artifact) {
  const parsed = parseArtifactObject(artifact, 'artifact reference');
  return Object.freeze({
    id: parsed.artifactId,
    kind: 'artifact',
    contentHash: parsed.contentHash,
  });
}

/**
 * @param {object} options
 * @param {string} options.dataDir Alcode data directory.
 * @param {Function} [options.now] clock injection; defaults to `Date.now`.
 */
export function createArtifactStore({ dataDir, now = Date.now } = {}) {
  if (valueTag(dataDir) !== '[object String]' || dataDir.trim() === '') {
    fail(ARTIFACT_STORE_ERROR_CODES.invalidNamespace, 'artifact store requires a data directory');
  }
  if (Object.prototype.toString.call(now) !== '[object Function]') {
    fail(ARTIFACT_STORE_ERROR_CODES.invalidMetadata, 'artifact store clock must be a function');
  }

  const rootDir = path.join(dataDir.trim(), STORE_DIR_NAME);

  const runDirectory = (teamRunId) => {
    const parsed = parseWith(
      TeamRunIdSchema,
      teamRunId,
      ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
      'teamRunId',
    );
    return path.join(rootDir, parsed);
  };

  const metadataPath = (runDir, artifactId) => {
    const parsed = parseWith(
      SafeIdSchema,
      artifactId,
      ARTIFACT_STORE_ERROR_CODES.invalidId,
      'artifactId',
    );
    return path.join(runDir, VERSIONS_DIR_NAME, `${parsed}${METADATA_SUFFIX}`);
  };

  const blobPath = (runDir, contentHash) => {
    const parsed = parseWith(
      ContentHashSchema,
      contentHash,
      ARTIFACT_STORE_ERROR_CODES.corruptContent,
      'contentHash',
    );
    return path.join(runDir, BLOBS_DIR_NAME, parsed);
  };

  const withRunLock = async (runDir, operation) => {
    try {
      return await withSourceControlFileLock(path.join(runDir, LOCK_FILE_NAME), operation);
    } catch (error) {
      if (error instanceof ArtifactStoreError) throw error;
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (code.startsWith('SOURCE_CONTROL_LOCK_')) {
        fail(
          ARTIFACT_STORE_ERROR_CODES.storeLocked,
          `artifact store is locked or unavailable: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      throw error;
    }
  };

  const readMetadata = async (runDir, teamRunId, artifactId) => {
    const filePath = metadataPath(runDir, artifactId);
    let content;
    try {
      content = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        fail(
          ARTIFACT_STORE_ERROR_CODES.notFound,
          `artifact ${teamRunId}/${artifactId} was not found`,
        );
      }
      throw error;
    }
    return parseArtifactRecord(content, teamRunId, artifactId);
  };

  const listArtifacts = async (runDir, teamRunId) => {
    const directory = path.join(runDir, VERSIONS_DIR_NAME);
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const artifacts = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(METADATA_SUFFIX) || entry.name.startsWith('.')) continue;
      const artifactId = entry.name.slice(0, -METADATA_SUFFIX.length);
      artifacts.push(await readMetadata(runDir, teamRunId, artifactId));
    }
    return artifacts;
  };

  const readContent = async (runDir, artifact) => {
    const filePath = blobPath(runDir, artifact.contentHash);
    let content;
    try {
      content = await fs.promises.readFile(filePath);
    } catch (error) {
      if (isEnoent(error)) {
        fail(
          ARTIFACT_STORE_ERROR_CODES.contentMissing,
          `artifact ${artifact.teamRunId}/${artifact.artifactId} has no stored content`,
        );
      }
      throw error;
    }
    if (content.length !== artifact.byteSize || artifactContentHash(content) !== artifact.contentHash) {
      fail(
        ARTIFACT_STORE_ERROR_CODES.corruptContent,
        `artifact ${artifact.teamRunId}/${artifact.artifactId} content does not match its hash`,
      );
    }
    return content;
  };

  const writeBlob = async (runDir, content, contentHash) => {
    const filePath = blobPath(runDir, contentHash);
    let existing = null;
    try {
      existing = await fs.promises.readFile(filePath);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    if (existing !== null) {
      if (existing.length !== content.length || artifactContentHash(existing) !== contentHash) {
        fail(
          ARTIFACT_STORE_ERROR_CODES.corruptContent,
          `artifact blob ${contentHash} exists with different bytes`,
        );
      }
      return;
    }

    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const descriptor = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, content);
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      try {
        fs.linkSync(tmp, filePath);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const raced = await fs.promises.readFile(filePath);
        if (raced.length !== content.length || artifactContentHash(raced) !== contentHash) {
          fail(
            ARTIFACT_STORE_ERROR_CODES.corruptContent,
            `artifact blob ${contentHash} was created with different bytes`,
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };

  const writeVersion = async (runDir, artifact) => {
    const filePath = metadataPath(runDir, artifact.artifactId);
    let existingContent = null;
    try {
      existingContent = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    if (existingContent !== null) {
      const existing = parseArtifactRecord(existingContent, artifact.teamRunId, artifact.artifactId);
      if (
        existing.contentHash === artifact.contentHash
        && existing.taskId === artifact.taskId
        && existing.filename === artifact.filename
        && existing.versionNumber === artifact.versionNumber
      ) {
        return existing;
      }
      fail(
        ARTIFACT_STORE_ERROR_CODES.conflict,
        `artifact version ${artifact.artifactId} already exists with different content`,
      );
    }

    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomic(filePath, `${JSON.stringify(artifact, null, 2)}\n`);
    return artifact;
  };

  const persistArtifact = async (runDir, artifact, content) => {
    await writeBlob(runDir, content, artifact.contentHash);
    return writeVersion(runDir, artifact);
  };

  const readUnlocked = async (runDir, teamRunId, artifactId) => {
    const artifact = await readMetadata(runDir, teamRunId, artifactId);
    const content = await readContent(runDir, artifact);
    return { artifact, content };
  };

  const parseWriteInput = (input) => {
    const request = requireObject(input, 'artifact write');
    const teamRunId = parseWith(
      TeamRunIdSchema,
      request.teamRunId,
      ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
      'teamRunId',
    );
    const taskId = parseWith(
      SafeIdSchema,
      request.taskId,
      ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
      'taskId',
    );
    const filename = normalizeFilename(request.filename);
    const content = normalizeContent(request.content);
    const mediaType = normalizeMediaType(request.mediaType);
    const provenance = normalizeProvenance(request.provenance);
    return { teamRunId, taskId, filename, content, mediaType, provenance };
  };

  const parseReadInput = (input) => {
    const request = requireObject(input, 'artifact read');
    return {
      teamRunId: parseWith(
        TeamRunIdSchema,
        request.teamRunId,
        ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
        'teamRunId',
      ),
      artifactId: parseWith(
        SafeIdSchema,
        request.artifactId,
        ARTIFACT_STORE_ERROR_CODES.invalidId,
        'artifactId',
      ),
    };
  };

  return {
    /**
     * Append one immutable version. The version number is allocated inside the
     * run lock for `(taskId, filename)`; two outputs with the same name become
     * two versions, and an existing version id is never replaced.
     */
    async write(rawInput) {
      const input = parseWriteInput(rawInput);
      const runDir = runDirectory(input.teamRunId);
      return withRunLock(runDir, async () => {
        const artifacts = await listArtifacts(runDir, input.teamRunId);
        const versionNumber = nextVersionNumber(artifacts, input.taskId, input.filename);
        const contentHash = artifactContentHash(input.content);
        const artifactId = deriveArtifactId({ ...input, versionNumber, contentHash });
        const artifact = buildArtifactRecord({
          artifactId,
          teamRunId: input.teamRunId,
          taskId: input.taskId,
          versionNumber,
          contentHash,
          mediaType: input.mediaType,
          filename: input.filename,
          provenance: input.provenance,
          content: input.content,
          createdAt: now(),
        });
        return persistArtifact(runDir, artifact, input.content);
      });
    },

    /** Read one version's metadata and verified bytes. */
    async read(rawInput) {
      const input = parseReadInput(rawInput);
      const runDir = runDirectory(input.teamRunId);
      return withRunLock(runDir, () => readUnlocked(runDir, input.teamRunId, input.artifactId));
    },

    /**
     * Resolve a run-record ref (`{id, contentHash}`). A hash mismatch is
     * refused; the caller never receives bytes the record did not name.
     */
    async readRef(rawInput) {
      const request = requireObject(rawInput, 'artifact read ref');
      const teamRunId = parseWith(
        TeamRunIdSchema,
        request.teamRunId,
        ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
        'teamRunId',
      );
      const ref = requireObject(request.ref, 'artifact ref');
      const artifactId = parseWith(
        SafeIdSchema,
        ref.id,
        ARTIFACT_STORE_ERROR_CODES.invalidId,
        'ref.id',
      );
      const expectedHash = ref.contentHash === undefined
        ? undefined
        : parseWith(
          ContentHashSchema,
          ref.contentHash,
          ARTIFACT_STORE_ERROR_CODES.refMismatch,
          'ref.contentHash',
        );

      const runDir = runDirectory(teamRunId);
      return withRunLock(runDir, async () => {
        const resolved = await readUnlocked(runDir, teamRunId, artifactId);
        if (expectedHash !== undefined && resolved.artifact.contentHash !== expectedHash) {
          fail(
            ARTIFACT_STORE_ERROR_CODES.refMismatch,
            `artifact ${artifactId} resolves to ${resolved.artifact.contentHash}, not ${expectedHash}`,
          );
        }
        return resolved;
      });
    },

    /** Metadata only, oldest version first. A corrupt file fails the listing. */
    async list(rawInput) {
      const request = requireObject(rawInput, 'artifact list');
      const teamRunId = parseWith(
        TeamRunIdSchema,
        request.teamRunId,
        ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
        'teamRunId',
      );
      const taskId = request.taskId === undefined
        ? undefined
        : parseWith(
          SafeIdSchema,
          request.taskId,
          ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
          'taskId',
        );
      const filename = request.filename === undefined ? undefined : normalizeFilename(request.filename);

      const runDir = runDirectory(teamRunId);
      return withRunLock(runDir, async () => {
        const artifacts = await listArtifacts(runDir, teamRunId);
        return artifacts
          .filter((artifact) => taskId === undefined || artifact.taskId === taskId)
          .filter((artifact) => filename === undefined || artifact.filename === filename)
          .sort((left, right) => {
            if (left.taskId !== right.taskId) return left.taskId < right.taskId ? -1 : 1;
            if (left.filename !== right.filename) return left.filename < right.filename ? -1 : 1;
            if (left.versionNumber !== right.versionNumber) return left.versionNumber - right.versionNumber;
            return left.createdAt - right.createdAt;
          });
      });
    },

    /**
     * Append a new version whose bytes equal an existing version's. History is
     * never rewritten; the caller reads the returned version for its content.
     */
    async restore(rawInput) {
      const request = requireObject(rawInput, 'artifact restore');
      const teamRunId = parseWith(
        TeamRunIdSchema,
        request.teamRunId,
        ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
        'teamRunId',
      );
      const taskId = parseWith(
        SafeIdSchema,
        request.taskId,
        ARTIFACT_STORE_ERROR_CODES.invalidNamespace,
        'taskId',
      );
      const artifactId = parseWith(
        SafeIdSchema,
        request.artifactId,
        ARTIFACT_STORE_ERROR_CODES.invalidId,
        'artifactId',
      );
      const requestedProvenance = request.provenance === undefined
        ? undefined
        : normalizeProvenance(request.provenance);

      const runDir = runDirectory(teamRunId);
      return withRunLock(runDir, async () => {
        const source = await readMetadata(runDir, teamRunId, artifactId);
        if (source.taskId !== taskId) {
          fail(
            ARTIFACT_STORE_ERROR_CODES.taskMismatch,
            `artifact ${artifactId} belongs to task ${source.taskId}, not ${taskId}`,
          );
        }
        const content = await readContent(runDir, source);
        const artifacts = await listArtifacts(runDir, teamRunId);
        const versionNumber = nextVersionNumber(artifacts, source.taskId, source.filename);
        const restoreRef = `artifact:${source.artifactId}@${source.contentHash}`;
        const provenance = requestedProvenance ?? {
          createdBy: 'system',
          sourceRefs: [...source.provenance.sourceRefs],
        };
        if (requestedProvenance === undefined) {
          if (source.provenance.instanceId !== undefined) provenance.instanceId = source.provenance.instanceId;
          if (source.provenance.definitionSnapshotId !== undefined) {
            provenance.definitionSnapshotId = source.provenance.definitionSnapshotId;
          }
          if (source.provenance.calculation !== undefined) provenance.calculation = source.provenance.calculation;
        }
        provenance.sourceRefs = [...new Set([...provenance.sourceRefs, restoreRef])];

        const contentHash = artifactContentHash(content);
        const nextArtifactId = deriveArtifactId({
          teamRunId,
          taskId: source.taskId,
          filename: source.filename,
          versionNumber,
          contentHash,
        });
        const artifact = buildArtifactRecord({
          artifactId: nextArtifactId,
          teamRunId,
          taskId: source.taskId,
          versionNumber,
          contentHash,
          mediaType: source.mediaType,
          filename: source.filename,
          provenance,
          content,
          createdAt: now(),
        });
        return persistArtifact(runDir, artifact, content);
      });
    },

    /** Directory and file paths are exposed for diagnostics and tests. */
    paths: Object.freeze({
      root: rootDir,
      run: (teamRunId) => runDirectory(teamRunId),
      metadata: (teamRunId, artifactId) => metadataPath(runDirectory(teamRunId), artifactId),
      blob: (teamRunId, contentHash) => blobPath(runDirectory(teamRunId), contentHash),
    }),
  };
}
