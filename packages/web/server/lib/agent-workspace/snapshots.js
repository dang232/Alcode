// Immutable Agent Workspace definition snapshots.
//
// One snapshot file is one `AgentDefinitionSnapshot` from `contracts.js` — the
// task-8 schema is the persisted shape, not a second record format. A snapshot
// is written once under `<dataDir>/agent-library/snapshots/<definitionId>/` and
// is never overwritten: the same id with the same content is idempotent, the
// same id with different content is a conflict.
//
// The file's `contentHash` covers the canonical-JSON body without the hash
// itself. `toAgentSnapshotRecordContent` returns exactly that body so task-7's
// team-core `agent_snapshot` record can store it without translation; the
// record's own `contentHash` then equals `snapshot.contentHash`.
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import {
  AgentDefinitionSnapshotSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';

const SNAPSHOTS_DIR_NAME = 'snapshots';
const SNAPSHOT_FILE_SUFFIX = '.json';
// Mirrors task-8 `IdSchema` in `contracts.js` and task-7
// `WorkspaceRecordIdSchema`; a path segment may not contain separators.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class AgentSnapshotStoreError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'AgentSnapshotStoreError';
    this.code = code;
  }
}

function isEnoent(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function assertSafeId(value, label) {
  if (!SAFE_ID.test(value) || value.length > 128) {
    throw new AgentSnapshotStoreError(`${label} is not a safe snapshot identifier`, 'invalid_snapshot_id');
  }
}

function snapshotDirectory(rootDir, definitionId) {
  assertSafeId(definitionId, 'definitionId');
  return path.join(rootDir, definitionId);
}

function snapshotFile(rootDir, definitionId, snapshotId) {
  assertSafeId(snapshotId, 'snapshotId');
  return path.join(snapshotDirectory(rootDir, definitionId), `${snapshotId}${SNAPSHOT_FILE_SUFFIX}`);
}

function snapshotContent(snapshot) {
  const { contentHash, ...content } = snapshot;
  return content;
}

function parseSnapshot(content, definitionId, snapshotId) {
  let raw;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    throw new AgentSnapshotStoreError(
      `snapshot ${definitionId}/${snapshotId} is not valid JSON`,
      'corrupt_agent_snapshot',
      { cause: error },
    );
  }

  const parsed = AgentDefinitionSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentSnapshotStoreError(
      `snapshot ${definitionId}/${snapshotId} does not match the snapshot contract: ${parsed.error.message}`,
      'corrupt_agent_snapshot',
    );
  }
  if (parsed.data.definitionId !== definitionId || parsed.data.snapshotId !== snapshotId) {
    throw new AgentSnapshotStoreError(
      `snapshot ${definitionId}/${snapshotId} does not match its file identity`,
      'corrupt_agent_snapshot',
    );
  }
  return createAgentDefinitionSnapshot(snapshotContent(parsed.data));
}

/**
 * Returns the task-7 record body: the snapshot without its own `contentHash`.
 * Hashing this body with `snapshotContentHash` reproduces the snapshot hash.
 */
export function toAgentSnapshotRecordContent(snapshot) {
  return snapshotContent(AgentDefinitionSnapshotSchema.parse(snapshot));
}

/**
 * @param {object} options
 * @param {string} options.dataDir Alcode data directory.
 */
export function createAgentSnapshotStore({ dataDir }) {
  if (!dataDir) throw new Error('agent snapshot store requires a data directory');

  const rootDir = path.join(dataDir, 'agent-library', SNAPSHOTS_DIR_NAME);
  const lockPath = path.join(rootDir, '.snapshots.lock');

  const withSnapshotLock = async (operation) => {
    try {
      return await withSourceControlFileLock(lockPath, operation);
    } catch (error) {
      if (error instanceof AgentSnapshotStoreError) throw error;
      throw new AgentSnapshotStoreError(
        `agent snapshot store is locked or unavailable: ${error instanceof Error ? error.message : String(error)}`,
        'snapshot_store_locked',
        { cause: error },
      );
    }
  };

  const readUnlocked = async (definitionId, snapshotId) => {
    const filePath = snapshotFile(rootDir, definitionId, snapshotId);
    let content;
    try {
      content = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        throw new AgentSnapshotStoreError(
          `snapshot ${definitionId}/${snapshotId} was not found`,
          'snapshot_not_found',
        );
      }
      throw error;
    }
    return parseSnapshot(content, definitionId, snapshotId);
  };

  return {
    /**
     * Persist one snapshot body (without `contentHash`). The returned value is
     * the validated, deeply frozen contract object.
     */
    async write(input) {
      let snapshot;
      try {
        snapshot = createAgentDefinitionSnapshot(input);
      } catch (error) {
        throw new AgentSnapshotStoreError(
          `snapshot ${input?.definitionId ?? '?'}/${input?.snapshotId ?? '?'} is invalid: ${error instanceof Error ? error.message : String(error)}`,
          'invalid_agent_snapshot',
          { cause: error },
        );
      }

      return withSnapshotLock(async () => {
        const directory = snapshotDirectory(rootDir, snapshot.definitionId);
        const filePath = snapshotFile(rootDir, snapshot.definitionId, snapshot.snapshotId);

        let existingContent = null;
        try {
          existingContent = await fs.promises.readFile(filePath, 'utf8');
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }

        if (existingContent !== null) {
          const existing = parseSnapshot(existingContent, snapshot.definitionId, snapshot.snapshotId);
          if (existing.contentHash === snapshot.contentHash) return existing;
          throw new AgentSnapshotStoreError(
            `snapshot ${snapshot.definitionId}/${snapshot.snapshotId} already exists with different content`,
            'snapshot_conflict',
          );
        }

        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
        writeFileAtomic(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
        return snapshot;
      });
    },

    /** Read one snapshot. Missing and corrupt snapshots throw; neither is empty. */
    async read(definitionId, snapshotId) {
      return withSnapshotLock(() => readUnlocked(definitionId, snapshotId));
    },

    /**
     * Observation read for discovery. Snapshot files are immutable and written
     * by atomic rename, so this path never needs the write lock — and must not
     * create its lock file just to answer a read-only search.
     */
    async readReadOnly(definitionId, snapshotId) {
      return readUnlocked(definitionId, snapshotId);
    },

    /** Newest last. A corrupt snapshot file fails the whole listing. */
    async list(definitionId) {
      return withSnapshotLock(async () => {
        const directory = snapshotDirectory(rootDir, definitionId);
        let entries;
        try {
          entries = await fs.promises.readdir(directory, { withFileTypes: true });
        } catch (error) {
          if (isEnoent(error)) return [];
          throw error;
        }

        const snapshots = [];
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith(SNAPSHOT_FILE_SUFFIX)) continue;
          const snapshotId = entry.name.slice(0, -SNAPSHOT_FILE_SUFFIX.length);
          if (snapshotId.startsWith('.')) continue;
          snapshots.push(await readUnlocked(definitionId, snapshotId));
        }
        snapshots.sort((left, right) => (
          left.definitionVersion - right.definitionVersion || left.capturedAt - right.capturedAt
        ));
        return snapshots;
      });
    },

    /** Directory and file paths are exposed for diagnostics and tests. */
    paths: {
      root: rootDir,
      file: (definitionId, snapshotId) => snapshotFile(rootDir, definitionId, snapshotId),
    },
  };
}
