import { describe, expect, it } from 'bun:test';

import { WORKSPACE_EVENT_KINDS, buildWorkspaceEvent, buildWorkspaceTaskEvent, workspaceEventType } from './events.js';

describe('workspace event builder', () => {
  it('names every kind in the one workspace event family', () => {
    expect(WORKSPACE_EVENT_KINDS).toEqual([
      'run', 'task', 'agent', 'actor', 'watcher', 'baseline', 'integration', 'artifact', 'check', 'approval',
    ]);
    for (const kind of WORKSPACE_EVENT_KINDS) {
      expect(workspaceEventType(kind)).toBe(`alcode:workspace.${kind}.updated`);
    }
  });

  it('rejects a kind outside the vocabulary instead of inventing a type', () => {
    expect(() => workspaceEventType('budget')).toThrow(TypeError);
    expect(() => buildWorkspaceEvent('budget', { teamRunId: 'run-1' })).toThrow(TypeError);
  });

  it('copies the directory into the payload so the SSE path routes like the WS path', () => {
    const event = buildWorkspaceEvent('run', { teamRunId: 'run-1', status: 'running' }, '/repo');
    expect(event).toEqual({
      type: 'alcode:workspace.run.updated',
      properties: { teamRunId: 'run-1', status: 'running', directory: '/repo' },
    });
  });

  it('projects a task row to the shape the UI store keys by', () => {
    const event = buildWorkspaceTaskEvent({
      teamRunId: 'run-1',
      id: 7,
      subject: 'Implement',
      status: 'in_progress',
      owner: 'coder',
      updatedAt: 42,
    }, '/repo');
    expect(event.properties.task).toEqual({
      taskId: '7',
      subject: 'Implement',
      status: 'in_progress',
      owner: 'coder',
      updatedAt: 42,
    });
  });
});
