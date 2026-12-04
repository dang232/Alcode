import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

// Path constants in the agent-config module freeze when it loads, so point the
// user layer at an empty scratch directory before importing the library.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-agent-library-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { createAgentLibrary } = await import('./library.js');
const { getAgentConfig, updateAgent, createAgent } = await import('../opencode/agents.js');
const { snapshotContentHash } = await import('./contracts.js');
const { toAgentSnapshotRecordContent } = await import('./snapshots.js');
const { loadWorkspaceRecord, writeWorkspaceRecord } = await import('../../../../omo-engine/team-core/src/team-workspace-store/records.ts');
const { createTeamModeConfig, createWorkspaceRun } = await import('../../../../omo-engine/team-core/src/team-workspace-store/test-support.ts');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

// The config-path constants are shared by the whole file, so a test that
// writes a user-level override for a built-in must not leak it into the next
// test's catalog snapshot.
afterEach(() => {
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'agents', 'sisyphus.md'), { force: true });
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json'), { force: true });
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'prompts'), { recursive: true, force: true });
});

let caseNumber = 0;

function makeCase() {
  caseNumber += 1;
  const directory = path.join(root, `case-${caseNumber}`);
  const dataDir = path.join(directory, 'data');
  const projectDirectory = path.join(directory, 'project');
  fs.mkdirSync(projectDirectory, { recursive: true });
  return { dataDir, projectDirectory };
}

function makeLibrary({ dataDir, projectDirectory, ...overrides }) {
  return createAgentLibrary({
    dataDir,
    projectDirectory,
    builtinAgentNames: ['sisyphus'],
    resolveDefaultModel: () => 'anthropic/default-model',
    ...overrides,
  });
}

function agentConfig(system, overrides = {}) {
  return {
    description: 'QA reviewer that checks a change against its acceptance criteria.',
    system,
    model: 'anthropic/claude-test',
    request: { body: { temperature: 0.2 } },
    ...overrides,
  };
}

const outputContract = {
  format: 'markdown',
  requiredSections: ['findings'],
  requiredArtifacts: [],
  acceptanceCriteria: ['every finding cites evidence'],
};

describe('agent library', () => {
  it('seeds built-ins read-only from the existing catalog and writes their first snapshot', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });

    const summary = await library.initialize();
    expect(summary).toMatchObject({ created: 1, updated: 0, skipped: [] });

    const builtin = await library.getDefinition('sisyphus');
    expect(builtin.scope).toBe('builtin');
    expect(builtin.lifecycle).toBe('active');
    expect(builtin.definitionVersion).toBe(1);

    const snapshot = await library.getSnapshot(builtin.id, builtin.currentSnapshotId);
    expect(snapshot.agentName).toBe('sisyphus');
    expect(snapshot.instructions).toContain('sisyphus');
    expect(snapshot.model).toEqual({ providerID: 'anthropic', modelID: 'claude-opus-5-5', variant: 'max' });
    expect(snapshot.resolution.provenance).toBe('provider-fallback');
    expect(snapshot.fallback.policy).toBe('explicit');

    await expect(library.updateDefinition(builtin.id, { config: { system: 'hacked built-in' } }))
      .rejects.toMatchObject({ code: 'builtin_read_only' });
    await expect(library.archiveDefinition(builtin.id))
      .rejects.toMatchObject({ code: 'builtin_read_only' });

    expect(getAgentConfig('sisyphus', projectDirectory).source).toBe('catalog');
    expect((await library.getDefinition(builtin.id)).currentSnapshotHash).toBe(builtin.currentSnapshotHash);
  });

  it('stores the exact task-7 agent_snapshot record body for a run', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    const definition = await library.createDefinition({
      agentName: 'run-bound-reviewer',
      config: agentConfig('run-bound instructions'),
    });
    const snapshot = await library.getSnapshot(definition.id, definition.currentSnapshotId);
    const teamConfig = createTeamModeConfig(path.join(dataDir, 'team-runtime'));
    const runtimeState = await createWorkspaceRun(teamConfig);
    const teamRunId = runtimeState.teamRunId;

    const record = await writeWorkspaceRecord(teamRunId, 'agent_snapshot', {
      id: snapshot.snapshotId,
      content: toAgentSnapshotRecordContent(snapshot),
    }, teamConfig);
    expect(record.contentHash).toBe(snapshot.contentHash);
    expect(record.id).toBe(snapshot.snapshotId);

    const reconstructed = await loadWorkspaceRecord(
      teamRunId,
      'agent_snapshot',
      snapshot.snapshotId,
      createTeamModeConfig(path.join(dataDir, 'team-runtime')),
    );
    expect(reconstructed.contentHash).toBe(snapshot.contentHash);
    expect(reconstructed.content).toEqual(toAgentSnapshotRecordContent(snapshot));
  });

  it('creates, edits and reconstructs version 1 after a restart without mutating it', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });

    const created = await library.createDefinition({
      agentName: 'qa-reviewer',
      config: agentConfig('version one instructions'),
      tags: ['qa', 'review'],
      domains: ['quality'],
      outputContract,
    });
    expect(created.definitionVersion).toBe(1);
    expect(created.scope).toBe('personal');
    expect(created.tags).toEqual(['qa', 'review']);

    const versionOne = await library.getSnapshot(created.id, created.currentSnapshotId);
    expect(versionOne.instructions).toBe('version one instructions');
    expect(versionOne.parameters.temperature).toBe(0.2);
    expect(versionOne.outputContract).toEqual({
      ...outputContract,
      requiredSections: ['findings'],
      requiredArtifacts: [],
      acceptanceCriteria: ['every finding cites evidence'],
    });
    // The task-7 record convention: the record body is the snapshot without
    // its own hash, and team-core hashing reproduces the snapshot hash.
    expect(snapshotContentHash(toAgentSnapshotRecordContent(versionOne))).toBe(versionOne.contentHash);

    const versionOneFile = library.snapshotPaths.file(created.id, created.currentSnapshotId);
    const versionOneBytes = fs.readFileSync(versionOneFile, 'utf8');

    // The current definition record references the config; the prompt lives in
    // the agent `.md`, never in the library index.
    const indexText = fs.readFileSync(library.indexPath, 'utf8');
    expect(indexText).not.toContain('version one instructions');

    const edited = await library.updateDefinition(created.id, {
      config: { system: 'version two instructions', model: 'anthropic/claude-test-2' },
    });
    expect(edited.definitionVersion).toBe(2);
    expect(edited.currentSnapshotId).not.toBe(created.currentSnapshotId);
    expect(edited.currentSnapshotHash).not.toBe(created.currentSnapshotHash);

    const versionTwo = await library.getSnapshot(edited.id, edited.currentSnapshotId);
    expect(versionTwo.instructions).toBe('version two instructions');
    expect(versionTwo.model.modelID).toBe('claude-test-2');

    // Simulate the run reference a controller stores: snapshot id plus hash.
    const runReference = {
      definitionId: created.id,
      snapshotId: created.currentSnapshotId,
      snapshotHash: created.currentSnapshotHash,
    };
    const restarted = makeLibrary({ dataDir, projectDirectory });
    const reconstructed = await restarted.getSnapshot(runReference.definitionId, runReference.snapshotId);
    expect(reconstructed.contentHash).toBe(runReference.snapshotHash);
    expect(reconstructed.instructions).toBe('version one instructions');
    expect(reconstructed.model.modelID).toBe('claude-test');

    // The v2 edit wrote a new file; the v1 file is byte-identical.
    expect(fs.readFileSync(versionOneFile, 'utf8')).toBe(versionOneBytes);
    const history = await restarted.listSnapshots(created.id);
    expect(history.map((snapshot) => snapshot.definitionVersion)).toEqual([1, 2]);
  });

  it('creates a project-scoped definition in the project config layer', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    const project = await library.createDefinition({
      agentName: 'project-reviewer',
      scope: 'project',
      config: agentConfig('project instructions'),
    });

    expect(project.scope).toBe('project');
    const configInfo = getAgentConfig('project-reviewer', projectDirectory);
    expect(configInfo.source).toBe('md');
    expect(configInfo.scope).toBe('project');
    expect((await library.getSnapshot(project.id, project.currentSnapshotId)).instructions)
      .toBe('project instructions');
  });

  it('adopts an existing user agent config without rewriting its prompt', async () => {
    const { dataDir, projectDirectory } = makeCase();
    createAgent('legacy-reviewer', agentConfig('legacy user instructions'), projectDirectory, 'user');
    const library = makeLibrary({ dataDir, projectDirectory });

    const adopted = await library.adoptDefinition({
      agentName: 'legacy-reviewer',
      scope: 'organization',
      tags: ['legacy'],
    });
    expect(adopted.scope).toBe('organization');
    expect(adopted.definitionVersion).toBe(1);
    expect(adopted.tags).toEqual(['legacy']);
    expect((await library.getSnapshot(adopted.id, adopted.currentSnapshotId)).instructions)
      .toBe('legacy user instructions');
    expect(getAgentConfig('legacy-reviewer', projectDirectory).config.system).toBe('legacy user instructions');

    const idempotent = await library.adoptDefinition({ agentName: 'legacy-reviewer', scope: 'organization' });
    expect(idempotent.definitionVersion).toBe(1);
    expect(idempotent.currentSnapshotId).toBe(adopted.currentSnapshotId);
  });

  it('freezes the referenced prompt file content instead of the reference', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const promptDirectory = path.join(process.env.OPENCODE_CONFIG_DIR, 'prompts');
    fs.mkdirSync(promptDirectory, { recursive: true });
    fs.writeFileSync(path.join(promptDirectory, 'shared.md'), 'referenced instructions', 'utf8');
    fs.writeFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json'), JSON.stringify({
      agents: {
        'file-agent': {
          description: 'Agent whose prompt lives in a file.',
          system: '{file:prompts/shared.md}',
        },
      },
    }), 'utf8');

    const library = makeLibrary({ dataDir, projectDirectory });
    const adopted = await library.adoptDefinition({ agentName: 'file-agent' });
    const snapshot = await library.getSnapshot(adopted.id, adopted.currentSnapshotId);
    expect(snapshot.instructions).toBe('referenced instructions');
    expect(snapshot.instructions).not.toBe('{file:prompts/shared.md}');

    fs.writeFileSync(path.join(promptDirectory, 'shared.md'), 'updated referenced instructions', 'utf8');
    const refreshed = await library.refreshDefinition('file-agent');
    expect(refreshed.definitionVersion).toBe(2);
    expect((await library.getSnapshot(refreshed.id, refreshed.currentSnapshotId)).instructions)
      .toBe('updated referenced instructions');
  });

  it('duplicates, disables, enables, archives and rolls back with a valid lifecycle', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });

    const created = await library.createDefinition({
      agentName: 'release-checker',
      config: agentConfig('rollback target instructions'),
      tags: ['release'],
    });
    const versionOne = await library.getSnapshot(created.id, created.currentSnapshotId);
    const edited = await library.updateDefinition(created.id, {
      config: { system: 'edited instructions' },
    });

    const duplicate = await library.duplicateDefinition(created.id, { agentName: 'release-checker-copy' });
    expect(duplicate.definitionVersion).toBe(1);
    expect(duplicate.scope).toBe('personal');
    const duplicateSnapshot = await library.getSnapshot(duplicate.id, duplicate.currentSnapshotId);
    expect(duplicateSnapshot.instructions).toBe('edited instructions');
    expect(duplicateSnapshot.model.modelID).toBe('claude-test');
    expect(duplicateSnapshot.tags).toEqual(['release']);

    const disabled = await library.disableDefinition(duplicate.id);
    expect(disabled.lifecycle).toBe('disabled');
    expect(disabled.definitionVersion).toBe(2);
    expect(getAgentConfig('release-checker-copy', projectDirectory).config.disabled).toBe(true);

    const enabled = await library.enableDefinition(duplicate.id);
    expect(enabled.lifecycle).toBe('active');
    expect(enabled.definitionVersion).toBe(3);
    expect(getAgentConfig('release-checker-copy', projectDirectory).config.disabled).toBe(false);

    const archived = await library.archiveDefinition(duplicate.id);
    expect(archived.lifecycle).toBe('archived');
    expect(archived.definitionVersion).toBe(4);
    expect(getAgentConfig('release-checker-copy', projectDirectory).config.disabled).toBe(true);
    await expect(library.updateDefinition(duplicate.id, { config: { system: 'after archive' } }))
      .rejects.toMatchObject({ code: 'definition_archived' });
    await expect(library.setLifecycle(duplicate.id, 'active'))
      .rejects.toMatchObject({ code: 'invalid_lifecycle_transition' });
    // Archiving retires the current definition; it never deletes the history a
    // running instance still points at.
    expect((await library.getSnapshot(duplicate.id, duplicateSnapshot.snapshotId)).instructions)
      .toBe('edited instructions');

    const rolledBack = await library.rollbackDefinition(created.id, { snapshotId: versionOne.snapshotId });
    expect(rolledBack.definitionVersion).toBe(3);
    expect(rolledBack.currentSnapshotId).not.toBe(versionOne.snapshotId);
    expect(rolledBack.currentSnapshotHash).not.toBe(versionOne.contentHash);
    const rolledBackSnapshot = await library.getSnapshot(rolledBack.id, rolledBack.currentSnapshotId);
    expect(rolledBackSnapshot.instructions).toBe('rollback target instructions');
    expect(rolledBackSnapshot.model.modelID).toBe('claude-test');
    expect(rolledBackSnapshot.definitionVersion).toBe(3);
    expect((await library.getSnapshot(created.id, edited.currentSnapshotId)).instructions)
      .toBe('edited instructions');
    expect((await library.listSnapshots(created.id)).map((snapshot) => snapshot.definitionVersion))
      .toEqual([1, 2, 3]);
  });

  it('keeps a user-level .md override winning over the catalog built-in', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    await library.initialize();
    const builtin = await library.getDefinition('sisyphus');

    updateAgent('sisyphus', { system: 'manual user override' }, projectDirectory);
    expect(getAgentConfig('sisyphus', projectDirectory).source).toBe('md');

    const refreshed = await library.refreshDefinition('sisyphus');
    expect(refreshed.scope).toBe('personal');
    expect(refreshed.definitionVersion).toBe(2);
    expect(refreshed.id).toBe(builtin.id);

    const snapshot = await library.getSnapshot(refreshed.id, refreshed.currentSnapshotId);
    expect(snapshot.instructions).toBe('manual user override');
    expect(snapshot.sourceConfigHash).not.toBe((await library.getSnapshot(builtin.id, builtin.currentSnapshotId)).sourceConfigHash);

    const restarted = makeLibrary({ dataDir, projectDirectory });
    const restartedDefinition = await restarted.getDefinition(refreshed.id);
    expect(restartedDefinition.scope).toBe('personal');
    expect(restartedDefinition.definitionVersion).toBe(2);
    expect((await restarted.getSnapshot(restartedDefinition.id, restartedDefinition.currentSnapshotId)).instructions)
      .toBe('manual user override');
  });

  it('keeps a draft disabled until a valid lifecycle transition activates it', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    const draft = await library.createDefinition({
      agentName: 'draft-reviewer',
      lifecycle: 'draft',
      config: agentConfig('draft instructions'),
    });

    expect(draft.lifecycle).toBe('draft');
    expect(draft.definitionVersion).toBe(1);
    expect(getAgentConfig('draft-reviewer', projectDirectory).config.disabled).toBe(true);
    expect((await library.getSnapshot(draft.id, draft.currentSnapshotId)).instructions).toBe('draft instructions');

    const active = await library.setLifecycle(draft.id, 'active');
    expect(active.lifecycle).toBe('active');
    expect(active.definitionVersion).toBe(2);
    expect(active.currentSnapshotId).not.toBe(draft.currentSnapshotId);
    expect(getAgentConfig('draft-reviewer', projectDirectory).config.disabled).toBe(false);
  });

  it('leaves a historical snapshot readable after the current definition is deleted', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    const created = await library.createDefinition({
      agentName: 'temporary-reviewer',
      config: agentConfig('historical instructions'),
    });
    const historical = await library.getSnapshot(created.id, created.currentSnapshotId);

    const deleted = await library.deleteDefinition(created.id);
    expect(deleted.lifecycle).toBe('archived');
    expect(deleted.definitionVersion).toBe(2);
    expect(getAgentConfig('temporary-reviewer', projectDirectory).source).toBe('none');

    const reconstructed = await library.getSnapshot(created.id, historical.snapshotId);
    expect(reconstructed.instructions).toBe('historical instructions');
    expect(reconstructed.contentHash).toBe(historical.contentHash);
    expect((await library.getDefinition(created.id)).lifecycle).toBe('archived');
  });

  it('falls back to the built-in when a user override is deleted', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    await library.initialize();
    const builtin = await library.getDefinition('sisyphus');

    updateAgent('sisyphus', { system: 'override that will be removed' }, projectDirectory);
    const personal = await library.refreshDefinition('sisyphus');
    expect(personal.scope).toBe('personal');

    const restored = await library.deleteDefinition(personal.id);
    expect(restored.scope).toBe('builtin');
    expect(restored.lifecycle).toBe('active');
    expect(restored.id).toBe(builtin.id);
    expect(getAgentConfig('sisyphus', projectDirectory).source).toBe('catalog');
    const snapshot = await library.getSnapshot(restored.id, restored.currentSnapshotId);
    expect(snapshot.instructions).toContain('sisyphus');
    expect(snapshot.instructions).not.toBe('override that will be removed');
    expect((await library.getDefinition(restored.id)).scope).toBe('builtin');
  });

  it('rejects a corrupt index instead of reading it as empty', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    await library.initialize();
    fs.writeFileSync(library.indexPath, '{not-json', 'utf8');

    const restarted = makeLibrary({ dataDir, projectDirectory });
    await expect(restarted.listDefinitions()).rejects.toMatchObject({ code: 'corrupt_library_index' });

    const second = makeCase();
    const secondLibrary = makeLibrary(second);
    await secondLibrary.initialize();
    const tampered = JSON.parse(fs.readFileSync(secondLibrary.indexPath, 'utf8'));
    tampered.definitions[0].id = 'def_wrong';
    fs.writeFileSync(secondLibrary.indexPath, JSON.stringify(tampered), 'utf8');
    await expect(makeLibrary(second).listDefinitions()).rejects.toMatchObject({ code: 'corrupt_library_index' });
  });

  it('rejects a corrupt snapshot instead of inventing an empty history', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({ dataDir, projectDirectory });
    const created = await library.createDefinition({
      agentName: 'corruptible-reviewer',
      config: agentConfig('snapshot instructions'),
    });
    fs.writeFileSync(
      library.snapshotPaths.file(created.id, created.currentSnapshotId),
      '{"snapshotId":"wrong"}',
      'utf8',
    );

    await expect(library.getSnapshot(created.id, created.currentSnapshotId))
      .rejects.toMatchObject({ code: 'corrupt_agent_snapshot' });
    await expect(library.listSnapshots(created.id))
      .rejects.toMatchObject({ code: 'corrupt_agent_snapshot' });
    await expect(library.getSnapshot(created.id, 'snap_missing'))
      .rejects.toMatchObject({ code: 'snapshot_not_found' });

    const builtin = await library.getDefinition('sisyphus');
    fs.writeFileSync(
      library.snapshotPaths.file(builtin.id, builtin.currentSnapshotId),
      '{"snapshotId":"wrong"}',
      'utf8',
    );
    const restarted = makeLibrary({ dataDir, projectDirectory });
    await expect(restarted.listDefinitions()).rejects.toMatchObject({ code: 'corrupt_agent_snapshot' });
  });

  it('reports a built-in it cannot snapshot instead of silently omitting it', async () => {
    const { dataDir, projectDirectory } = makeCase();
    const library = makeLibrary({
      dataDir,
      projectDirectory,
      builtinAgentNames: ['plan-consultant'],
      resolveDefaultModel: () => undefined,
    });

    const summary = await library.initialize();
    expect(summary.created).toBe(0);
    expect(summary.skipped).toEqual([
      expect.objectContaining({ agentName: 'plan-consultant', code: 'agent_model_unresolved' }),
    ]);
    expect(await library.listDefinitions()).toEqual([]);
  });
});
