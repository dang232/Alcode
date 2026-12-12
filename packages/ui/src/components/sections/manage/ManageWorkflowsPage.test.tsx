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
const { ManageWorkflowsPage } = await import('./ManageWorkflowsPage');
type WorkspaceWorkflowClient = import('@/lib/agent-workspace/agentWorkspaceWorkflows').WorkspaceWorkflowClient;
type WorkspaceWorkflow = import('@/lib/agent-workspace/agentWorkspaceWorkflows').WorkspaceWorkflow;
type AgentLibraryDefinition = import('@/lib/agentLibrary').AgentLibraryDefinition;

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
  description: 'Plan then deliver',
  definitionVersion: 2,
  scope: 'personal',
  lifecycle: 'active',
  stages: [
    { id: 'plan', name: 'Plan', dependsOn: [], agentDefinitionId: 'def_atlas', approvalRequired: false, inputs: [], outputs: ['plan.md'], acceptance: ['A clear plan'] },
    { id: 'deliver', name: 'Deliver', dependsOn: ['plan'], agentRole: 'implementer', approvalRequired: true, inputs: ['plan.md'], outputs: [], acceptance: [] },
  ],
  maxFanOut: 16,
  createdAt: 1,
  updatedAt: 2,
  currentSnapshotId: 'snap_workflow',
  currentSnapshotHash: HASH,
};

const createFakeClient = () => {
  const calls: string[] = [];
  const client: WorkspaceWorkflowClient = {
    list: async () => [workflow],
    get: async () => workflow,
    create: async (input) => {
      calls.push(`create:${input.name}:${JSON.stringify(input.stages)}`);
      return { ...workflow, id: 'workflow_new', name: input.name, displayName: input.displayName };
    },
    update: async (id, input) => {
      calls.push(`update:${id}:${JSON.stringify(input)}`);
      return { ...workflow, displayName: input.displayName ?? workflow.displayName, definitionVersion: 3 };
    },
    clone: async (id, input) => {
      calls.push(`clone:${id}:${input.displayName ?? ''}`);
      return { ...workflow, id: 'workflow_copy', name: 'plan-copy' };
    },
    archive: async (id) => {
      calls.push(`archive:${id}`);
      return { ...workflow, lifecycle: 'archived' };
    },
    snapshots: async () => ({
      workflow,
      snapshots: [
        { snapshotId: 'snap_v1', snapshotHash: 'b'.repeat(64), capturedAt: 1_700_000_000_000, definitionVersion: 1, name: 'plan', lifecycle: 'active' },
        { snapshotId: 'snap_workflow', snapshotHash: HASH, capturedAt: 1_800_000_000_000, definitionVersion: 2, name: 'plan', lifecycle: 'active' },
      ],
    }),
  };
  return { client, calls };
};

const render = async (client: WorkspaceWorkflowClient) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageWorkflowsPage
          client={client}
          library={{ listDefinitions: async () => [definition] }}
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

test('lists workflows with stages, routes and versions', async () => {
  const { client } = createFakeClient();
  await render(client);

  const text = container.textContent ?? '';
  expect(text).toContain('Plan flow');
  expect(text).toContain('Plan');
  expect(text).toContain('Deliver');
  expect(text).toContain('implementer');
  expect(text).toContain('Requires approval');
  expect(text).toContain('Version history');
  expect(container.querySelector('[data-manage-workflow="workflow_plan"]') !== null).toBe(true);
});

test('edit saves a new workflow version through the registry route', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Edit');
  const input = [...container.querySelectorAll('input')].find((element) => element.getAttribute('aria-label') === 'Display name');
  if (!(input instanceof HTMLInputElement)) throw new Error('missing display name input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, 'Plan flow v2');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Save changes');

  expect(calls.some((call) => call.startsWith('update:workflow_plan:'))).toBe(true);
  const recorded = calls.find((call) => call.startsWith('update:')) ?? '';
  expect(recorded).toContain('"displayName":"Plan flow v2"');
  expect(recorded).toContain('"agentRole":"implementer"');
});

test('clone and archive are real version transitions', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Duplicate');
  expect(calls.some((call) => call.startsWith('clone:workflow_plan:'))).toBe(true);

  await click('Archive');
  await click('Confirm archive');
  expect(calls).toContain('archive:workflow_plan');
});

test('an incomplete new stage is named, not sent as a fake create', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('New workflow');
  await click('Add stage');
  await click('Create');

  expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
  expect(container.textContent ?? '').toContain('Complete every stage');
});

test('create sends the workflow graph to the registry route', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('New workflow');
  await type('Name', 'release');
  await type('Display name', 'Release');
  await type('Stage name', 'Prepare release');
  await click('Create');

  const recorded = calls.find((call) => call.startsWith('create:release:')) ?? '';
  expect(recorded).toContain('"id":"plan"');
  expect(recorded).toContain('"name":"Prepare release"');
  expect(recorded).toContain('"agentDefinitionId":"def_atlas"');
});
