import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

let browser: Window;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const assignBrowserGlobals = (next: Window) => {
  Object.assign(globalThis, {
    window: next, document: next.document, navigator: next.navigator, localStorage: next.localStorage,
    Node: next.Node, Element: next.Element, HTMLElement: next.HTMLElement,
    HTMLInputElement: next.HTMLInputElement, HTMLTextAreaElement: next.HTMLTextAreaElement,
    Event: next.Event, FocusEvent: next.FocusEvent, CustomEvent: next.CustomEvent,
    MouseEvent: next.MouseEvent, KeyboardEvent: next.KeyboardEvent,
    MutationObserver: next.MutationObserver, ResizeObserver: next.ResizeObserver,
    getComputedStyle: next.getComputedStyle.bind(next),
    requestAnimationFrame: next.requestAnimationFrame.bind(next),
    cancelAnimationFrame: next.cancelAnimationFrame.bind(next), IS_REACT_ACT_ENVIRONMENT: true,
  });
};

assignBrowserGlobals(new Window({ url: 'http://localhost/' }));

beforeEach(() => {
  browser = new Window({ url: 'http://localhost/' });
  assignBrowserGlobals(browser);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { ManageTeamsPage } = await import('./ManageTeamsPage');
type WorkspaceTeamClient = import('@/lib/agent-workspace/agentWorkspaceTeams').WorkspaceTeamClient;
type WorkspaceTeam = import('@/lib/agent-workspace/agentWorkspaceTeams').WorkspaceTeam;
type AgentLibraryDefinition = import('@/lib/agentLibrary').AgentLibraryDefinition;
type WorkspaceWorkflow = import('@/lib/agent-workspace/agentWorkspaceWorkflows').WorkspaceWorkflow;

afterEach(async () => {
  await act(async () => root.unmount());
  browser.close();
  container.remove();
});

const HASH = 'a'.repeat(64);

const definition: AgentLibraryDefinition = {
  version: 1,
  id: 'def_atlas',
  agentName: 'atlas',
  displayName: 'Atlas',
  scope: 'personal',
  lifecycle: 'active',
  definitionVersion: 1,
  currentSnapshotId: 'snap_atlas',
  currentSnapshotHash: HASH,
  tags: [],
  domains: [],
  outputContract: { format: 'markdown', requiredSections: [], requiredArtifacts: [], acceptanceCriteria: [] },
  evaluationStatus: 'passed',
  createdAt: 1,
  updatedAt: 2,
  isBuiltIn: false,
  readOnly: false,
};

const workflow: WorkspaceWorkflow = {
  version: 1,
  id: 'workflow_plan',
  name: 'plan',
  displayName: 'Plan flow',
  definitionVersion: 2,
  scope: 'personal',
  lifecycle: 'active',
  stages: [{ id: 'plan', name: 'Plan', dependsOn: [], agentDefinitionId: 'def_atlas', approvalRequired: false, inputs: [], outputs: [], acceptance: [] }],
  maxFanOut: 16,
  createdAt: 1,
  updatedAt: 2,
  currentSnapshotId: 'snap_workflow',
  currentSnapshotHash: HASH,
};

const team: WorkspaceTeam = {
  version: 1,
  id: 'team_alpha',
  name: 'alpha',
  displayName: 'Alpha',
  description: 'Delivery team',
  definitionVersion: 2,
  scope: 'personal',
  lifecycle: 'active',
  lead: { memberKey: 'atlas', agentDefinitionId: 'def_atlas' },
  members: [{
    key: 'atlas',
    agentDefinitionId: 'def_atlas',
    agentName: 'atlas',
    definitionSnapshotId: 'snap_atlas',
    definitionSnapshotHash: HASH,
  }],
  executionMode: 'parallel',
  workflow: { definitionId: 'workflow_plan', definitionVersion: 2 },
  caps: { maxMembers: 4 },
  createdAt: 1,
  updatedAt: 2,
  currentSnapshotId: 'snap_team',
  currentSnapshotHash: HASH,
};

const createFakeClient = () => {
  const calls: string[] = [];
  const client: WorkspaceTeamClient = {
    list: async () => [team],
    get: async () => team,
    create: async (input) => {
      calls.push(`create:${input.name}`);
      return { ...team, id: 'team_new', name: input.name, displayName: input.displayName };
    },
    update: async (id, input) => {
      calls.push(`update:${id}:${JSON.stringify(input)}`);
      return { ...team, displayName: input.displayName ?? team.displayName, definitionVersion: team.definitionVersion + 1 };
    },
    clone: async (id, input) => {
      calls.push(`clone:${id}:${input.displayName ?? ''}`);
      return { ...team, id: 'team_copy', name: 'alpha-copy', displayName: input.displayName ?? 'Copy' };
    },
    archive: async (id) => {
      calls.push(`archive:${id}`);
      return { ...team, lifecycle: 'archived' };
    },
    snapshots: async () => ({
      team,
      snapshots: [
        { snapshotId: 'snap_v1', snapshotHash: 'b'.repeat(64), capturedAt: 1_700_000_000_000, definitionVersion: 1, name: 'alpha', lifecycle: 'active' },
        { snapshotId: 'snap_team', snapshotHash: HASH, capturedAt: 1_800_000_000_000, definitionVersion: 2, name: 'alpha', lifecycle: 'active' },
      ],
    }),
  };
  return { client, calls };
};

const render = async (client: WorkspaceTeamClient) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageTeamsPage
          client={client}
          library={{ listDefinitions: async () => [definition] }}
          workflows={{ list: async () => [workflow] }}
          directory="/repo"
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 80; step += 1) await Promise.resolve();
  });
};

const buttonWithText = (label: string): HTMLButtonElement | undefined => (
  [...container.querySelectorAll('button')].find((button) => button.textContent?.includes(label))
);

const click = async (label: string) => {
  const button = buttonWithText(label);
  if (!button) throw new Error(`missing button: ${label}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 60; step += 1) await Promise.resolve();
  });
};

const type = async (label: string, value: string) => {
  const input = [...container.querySelectorAll('input')].find((element) => element.getAttribute('aria-label') === label);
  if (!(input instanceof HTMLInputElement)) throw new Error(`missing input: ${label}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const clickRoleButton = async (label: string) => {
  const button = [...container.querySelectorAll('[role="button"]')].find((element) => element.textContent?.includes(label));
  if (!(button instanceof HTMLElement)) throw new Error(`missing role button: ${label}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 60; step += 1) await Promise.resolve();
  });
};

test('lists teams with their members and immutable versions', async () => {
  const { client } = createFakeClient();
  await render(client);

  const text = container.textContent ?? '';
  expect(text).toContain('Alpha');
  expect(text).toContain('atlas');
  expect(text).toContain('Workflow');
  expect(text).toContain('Version history');
  expect(text).toContain('Version 1');
  expect(container.querySelector('[data-manage-team="team_alpha"]') !== null).toBe(true);
});

test('edit writes a new team version through the registry route', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Edit');
  const input = [...container.querySelectorAll('input')].find((element) => element.getAttribute('aria-label') === 'Display name');
  if (!(input instanceof HTMLInputElement)) throw new Error('missing display name input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, 'Alpha Prime');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Save changes');

  expect(calls.some((call) => call.startsWith('update:team_alpha:'))).toBe(true);
  const recorded = calls.find((call) => call.startsWith('update:')) ?? '';
  expect(recorded).toContain('"displayName":"Alpha Prime"');
});

test('clone and archive are real version transitions', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Duplicate');
  expect(calls.some((call) => call.startsWith('clone:team_alpha:'))).toBe(true);

  await click('Archive');
  await click('Confirm archive');
  expect(calls).toContain('archive:team_alpha');
});

test('a create form offers the real workflow, member and lead fields', async () => {
  const { client } = createFakeClient();
  await render(client);

  await click('New team');
  const text = container.textContent ?? '';
  expect(text).toContain('New team');
  expect(text).toContain('Atlas');
  const create = buttonWithText('Create');
  expect(create?.disabled).toBe(true);
});

test('create sends the team contract to the registry route', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('New team');
  await type('Name', 'beta');
  await type('Display name', 'Beta');
  await clickRoleButton('Atlas');
  await click('Create');

  expect(calls).toContain('create:beta');
});
