import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceRefSchema } from '../../../../omo-engine/team-core/src/team-workspace-store/schemas.ts';
import {
  createWorkspaceMetadata,
  loadWorkspaceMetadata,
} from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import {
  createTeamModeConfig,
  createTemporaryWorkspaceBaseDir,
  createWorkspaceRun,
} from '../../../../omo-engine/team-core/src/team-workspace-store/test-support.ts';
import {
  ARTIFACT_STORE_ERROR_CODES,
  ArtifactStoreError,
  artifactContentHash,
  createArtifactStore,
  toArtifactWorkspaceRef,
} from './artifacts.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_RUN_ID = '22222222-2222-4222-8222-222222222222';

const directories = [];

async function temporaryDataDir() {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-workspace-artifacts-'));
  directories.push(directory);
  return directory;
}

function storeAt(dataDir) {
  return createArtifactStore({ dataDir });
}

function writeInput(overrides = {}) {
  return {
    teamRunId: RUN_ID,
    taskId: 'task-1',
    filename: 'report.md',
    mediaType: 'text/markdown',
    content: '# report v1\n',
    provenance: {
      createdBy: 'agent',
      instanceId: 'instance-1',
      definitionSnapshotId: 'snapshot-1',
      sourceRefs: ['session-1'],
    },
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('agent workspace artifact store', () => {
  it('creates two immutable versions for two outputs with the same name and hashes their exact bytes', async () => {
    const store = storeAt(await temporaryDataDir());

    const first = await store.write(writeInput({ content: '# report v1\n' }));
    const second = await store.write(writeInput({ content: '# report v2\n' }));

    expect(first.versionNumber).toBe(1);
    expect(second.versionNumber).toBe(2);
    expect(first.artifactId).not.toBe(second.artifactId);
    expect(first.filename).toBe('report.md');
    expect(second.filename).toBe('report.md');
    expect(first.contentHash).toBe(createHash('sha256').update('# report v1\n').digest('hex'));
    expect(second.contentHash).toBe(createHash('sha256').update('# report v2\n').digest('hex'));
    expect(artifactContentHash('# report v1\n')).toBe(first.contentHash);
    expect(first.mediaType).toBe('text/markdown');
    expect(first.provenance).toMatchObject({
      createdBy: 'agent',
      instanceId: 'instance-1',
      definitionSnapshotId: 'snapshot-1',
      sourceRefs: ['session-1'],
    });

    const readFirst = await store.read({ teamRunId: RUN_ID, artifactId: first.artifactId });
    const readSecond = await store.read({ teamRunId: RUN_ID, artifactId: second.artifactId });
    expect(readFirst.content.toString('utf8')).toBe('# report v1\n');
    expect(readSecond.content.toString('utf8')).toBe('# report v2\n');
    expect(readFirst.artifact).toEqual(first);
    expect(readSecond.artifact).toEqual(second);

    const versions = await store.list({ teamRunId: RUN_ID, taskId: 'task-1', filename: 'report.md' });
    expect(versions.map((artifact) => artifact.versionNumber)).toEqual([1, 2]);

    // The second write must not have mutated version one's metadata or bytes.
    expect((await store.read({ teamRunId: RUN_ID, artifactId: first.artifactId })).artifact).toEqual(first);
  });

  it('keeps one task from overwriting another task artifact with the same name', async () => {
    const store = storeAt(await temporaryDataDir());

    const first = await store.write(writeInput({
      taskId: 'task-1',
      filename: 'shared.md',
      content: 'task one\n',
    }));
    const second = await store.write(writeInput({
      taskId: 'task-2',
      filename: 'shared.md',
      content: 'task two\n',
    }));

    expect(first.versionNumber).toBe(1);
    expect(second.versionNumber).toBe(1);
    expect(first.artifactId).not.toBe(second.artifactId);

    expect((await store.read({ teamRunId: RUN_ID, artifactId: first.artifactId })).content.toString('utf8'))
      .toBe('task one\n');
    expect((await store.read({ teamRunId: RUN_ID, artifactId: second.artifactId })).content.toString('utf8'))
      .toBe('task two\n');

    await expect(store.restore({ teamRunId: RUN_ID, taskId: 'task-2', artifactId: first.artifactId }))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.taskMismatch });
    expect((await store.read({ teamRunId: RUN_ID, artifactId: first.artifactId })).artifact).toEqual(first);
  });

  it('lists, reads and restores an artifact after a restart', async () => {
    const dataDir = await temporaryDataDir();
    const first = await storeAt(dataDir).write(writeInput({ content: 'durable\n' }));

    const restarted = storeAt(dataDir);
    const listed = await restarted.list({ teamRunId: RUN_ID, taskId: 'task-1' });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(first);

    const read = await restarted.read({ teamRunId: RUN_ID, artifactId: first.artifactId });
    expect(read.content.toString('utf8')).toBe('durable\n');

    const restored = await restarted.restore({
      teamRunId: RUN_ID,
      taskId: 'task-1',
      artifactId: first.artifactId,
    });
    expect(restored.versionNumber).toBe(2);
    expect(restored.contentHash).toBe(first.contentHash);
    expect(restored.filename).toBe(first.filename);
    expect(restored.provenance.createdBy).toBe('system');
    expect(restored.provenance.sourceRefs).toContain(`artifact:${first.artifactId}@${first.contentHash}`);

    const afterRestartAgain = storeAt(dataDir);
    const all = await afterRestartAgain.list({ teamRunId: RUN_ID, taskId: 'task-1' });
    expect(all.map((artifact) => artifact.versionNumber)).toEqual([1, 2]);
    expect((await afterRestartAgain.read({ teamRunId: RUN_ID, artifactId: restored.artifactId })).content.toString('utf8'))
      .toBe('durable\n');
  });

  it('refuses traversal names and absolute model paths instead of turning them into storage paths', async () => {
    const store = storeAt(await temporaryDataDir());

    for (const filename of [
      '../escape.md',
      'reports/q1.md',
      '..\\escape.md',
      '/etc/passwd',
      'C:\\Users\\analyst\\report.md',
      '\\\\server\\share\\report.md',
      '..',
    ]) {
      await expect(store.write(writeInput({ filename })))
        .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.invalidPath });
    }

    await expect(store.write(writeInput({ taskId: '../task-1' })))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.invalidNamespace });
    await expect(store.write(writeInput({ teamRunId: '../run' })))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.invalidNamespace });

    expect(await store.list({ teamRunId: RUN_ID })).toEqual([]);
  });

  it('references artifacts by id and content hash from the run record', async () => {
    const baseDir = await createTemporaryWorkspaceBaseDir();
    directories.push(baseDir);
    const config = createTeamModeConfig(baseDir);
    const runtimeState = await createWorkspaceRun(config);
    const store = storeAt(baseDir);

    const artifact = await store.write(writeInput({
      teamRunId: runtimeState.teamRunId,
      taskId: 'task-1',
      filename: 'quarterly.md',
      content: 'forecast\n',
    }));
    const ref = toArtifactWorkspaceRef(artifact);

    expect(WorkspaceRefSchema.safeParse(ref).success).toBe(true);
    expect(ref).toEqual({
      id: artifact.artifactId,
      kind: 'artifact',
      contentHash: artifact.contentHash,
    });

    await createWorkspaceMetadata(runtimeState.teamRunId, {
      goal: { objective: 'Produce a quarterly artifact', strategy: 'workspace' },
      artifacts: [ref],
    }, config);

    const loaded = await loadWorkspaceMetadata(runtimeState.teamRunId, createTeamModeConfig(baseDir));
    expect(loaded.artifacts).toEqual([ref]);

    const resolved = await store.readRef({
      teamRunId: runtimeState.teamRunId,
      ref: loaded.artifacts[0],
    });
    expect(resolved.artifact.artifactId).toBe(artifact.artifactId);
    expect(resolved.content.toString('utf8')).toBe('forecast\n');

    await expect(store.readRef({
      teamRunId: runtimeState.teamRunId,
      ref: { id: artifact.artifactId, contentHash: 'f'.repeat(64) },
    })).rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.refMismatch });
  });

  it('fails visibly on corrupt metadata instead of returning an empty or partial listing', async () => {
    const store = storeAt(await temporaryDataDir());
    const artifact = await store.write(writeInput());

    await writeFile(store.paths.metadata(RUN_ID, artifact.artifactId), '{not-json');

    await expect(store.list({ teamRunId: RUN_ID }))
      .rejects.toBeInstanceOf(ArtifactStoreError);
    await expect(store.list({ teamRunId: RUN_ID }))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.corruptMetadata });
    await expect(store.read({ teamRunId: RUN_ID, artifactId: artifact.artifactId }))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.corruptMetadata });
    await expect(store.write(writeInput({ content: 'later\n' })))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.corruptMetadata });
  });

  it('fails visibly when stored bytes no longer match the recorded hash', async () => {
    const store = storeAt(await temporaryDataDir());
    const artifact = await store.write(writeInput());

    await writeFile(store.paths.blob(RUN_ID, artifact.contentHash), 'tampered\n');

    await expect(store.read({ teamRunId: RUN_ID, artifactId: artifact.artifactId }))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.corruptContent });
  });

  it('does not resolve an artifact id from another run', async () => {
    const dataDir = await temporaryDataDir();
    const store = storeAt(dataDir);
    const artifact = await store.write(writeInput());

    await expect(store.read({ teamRunId: OTHER_RUN_ID, artifactId: artifact.artifactId }))
      .rejects.toMatchObject({ code: ARTIFACT_STORE_ERROR_CODES.notFound });
  });
});
