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
const { ManageAiHrPage } = await import('./ManageAiHrPage');
type AgentLifecycleClient = import('@/lib/agent-workspace/agentHrLifecycle').AgentLifecycleClient;
type AgentLifecycleDefinition = import('@/lib/agent-workspace/agentHrLifecycle').AgentLifecycleDefinition;
type AgentLibraryDefinition = import('@/lib/agentLibrary').AgentLibraryDefinition;

afterEach(async () => {
  await act(async () => root.unmount());
  browser.close();
  container.remove();
});

const HASH = 'a'.repeat(64);

const definition = (overrides: Partial<AgentLifecycleDefinition> = {}): AgentLifecycleDefinition => ({
  id: 'def_atlas',
  agentName: 'atlas',
  displayName: 'Atlas',
  description: 'Planning lead',
  scope: 'personal',
  lifecycle: 'active',
  definitionVersion: 3,
  currentSnapshotId: 'snap_v3',
  currentSnapshotHash: HASH,
  tags: ['planning'],
  domains: ['software'],
  evaluationStatus: 'passed',
  updatedAt: 1_800_000_000_000,
  ...overrides,
});

const libraryDefinition = (overrides: Partial<AgentLibraryDefinition> = {}): AgentLibraryDefinition => ({
  ...definition(),
  version: 1,
  outputContract: { format: 'markdown', requiredSections: [], requiredArtifacts: [], acceptanceCriteria: [] },
  createdAt: 1,
  isBuiltIn: false,
  readOnly: false,
  ...overrides,
});

const createFakeClient = () => {
  const calls: string[] = [];
  const defs = [definition(), definition({ id: 'def_writer', agentName: 'writer', displayName: 'Writer' })];
  const client: AgentLifecycleClient = {
    caps: async () => ({ maxCreationsPerRun: 5, maxCreationsPerWindow: 20, windowMs: 24 * 60 * 60 * 1000 }),
    audit: async (query) => {
      calls.push(`audit:${query?.definitionId ?? ''}`);
      return {
        audits: [{
          version: 1,
          auditId: 'aud_1',
          at: 1_800_000_000_000,
          event: 'creation_saved',
          status: 'saved',
          definitionId: query?.definitionId ?? 'def_atlas',
          agentName: 'atlas',
          reason: 'evaluation_passed',
          message: 'Saved after evaluation',
        }],
        total: 1,
      };
    },
    observe: async (id) => {
      calls.push(`observe:${id}`);
      const found = defs.find((item) => item.id === id) ?? defs[0];
      return {
        definition: found,
        versions: [
          { snapshotId: 'snap_v2', definitionVersion: 2, contentHash: 'b'.repeat(64), capturedAt: 1_700_000_000_000 },
          { snapshotId: found.currentSnapshotId, definitionVersion: found.definitionVersion, contentHash: found.currentSnapshotHash, capturedAt: 1_800_000_000_000 },
        ],
        evaluations: [{ evaluationId: 'eval_1', createdAt: 1, result: 'pass', status: 'eligible', score: 0.9, model: 'anthropic/claude', sourceRevision: null, saved: true }],
        usage: {
          creationsStarted: 2, creationsSaved: 1, drafts: 1, denied: 0, reused: 1, instantiations: 3,
          successes: 4, failures: 1, cancelled: 0, tokensUsed: 4200, lastUsedAt: 1_800_000_000_000, failureReasons: [],
        },
        latestAuditAt: 1_800_000_000_000,
        caps: { maxCreationsPerRun: 5, maxCreationsPerWindow: 20, windowMs: 86_400_000 },
      };
    },
    create: async (input) => {
      calls.push(`create:${input.proposal.agentName}:${JSON.stringify(input.proposal)}`);
      const created = definition({ id: 'def_new', agentName: input.proposal.agentName, displayName: input.proposal.displayName });
      defs.push(created);
      return {
        outcome: 'saved',
        reused: false,
        saved: true,
        runId: 'run_1',
        parentSessionID: input.parentSessionID,
        decision: 'gap',
        reason: 'evaluation_passed',
        hrSession: { sessionID: 'ses_hr' },
        definition: created,
        snapshot: null,
        warnings: [],
      };
    },
    improve: async (id, input) => {
      calls.push(`improve:${id}:${JSON.stringify(input.updates)}`);
      return {
        runId: 'run_1',
        parentSessionID: input.parentSessionID,
        hrSession: { sessionID: 'ses_hr' },
        definition: definition({ id, displayName: input.updates.displayName ?? 'Atlas', definitionVersion: 4 }),
        snapshot: { snapshotId: 'snap_v4', definitionVersion: 4, contentHash: HASH, capturedAt: 1 },
        audit: { version: 1, auditId: 'aud_2', at: 2, event: 'version_improved', status: 'improved' },
      };
    },
    rollback: async (id, input) => {
      calls.push(`rollback:${id}:${input.snapshotId ?? ''}`);
      return {
        runId: 'run_1',
        parentSessionID: input.parentSessionID,
        hrSession: { sessionID: 'ses_hr' },
        definition: definition({ id, definitionVersion: 5 }),
        restoredFrom: { snapshotId: input.snapshotId ?? 'snap_v2', contentHash: 'b'.repeat(64) },
        audit: { version: 1, auditId: 'aud_3', at: 3, event: 'version_rolled_back', status: 'rolled_back' },
      };
    },
    retire: async (id, input) => {
      calls.push(`retire:${id}:${input.mode}`);
      return {
        runId: 'run_1',
        parentSessionID: input.parentSessionID,
        hrSession: { sessionID: 'ses_hr' },
        definition: definition({ id, lifecycle: input.mode === 'disable' ? 'disabled' : 'archived' }),
        audit: { version: 1, auditId: 'aud_4', at: 4, event: 'retired', status: 'retired' },
      };
    },
  };
  return { client, calls };
};

const render = async (client: AgentLifecycleClient) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageAiHrPage
          client={client}
          library={{ listDefinitions: async () => [libraryDefinition(), libraryDefinition({ id: 'def_writer', agentName: 'writer', displayName: 'Writer' })] }}
          directory="/repo"
          sessionId="ses_parent"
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

const input = (label: string): HTMLInputElement | HTMLTextAreaElement | null => {
  const element = [...container.querySelectorAll('input, textarea')].find((candidate) => candidate.getAttribute('aria-label') === label);
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element;
  return null;
};

const type = async (label: string, value: string) => {
  const element = input(label);
  if (!element) throw new Error(`missing input: ${label}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      'value',
    )?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

test('renders caps, observation and lifecycle history from the route', async () => {
  const { client } = createFakeClient();
  await render(client);

  const text = container.textContent ?? '';
  expect(text).toContain('Creation caps');
  expect(text).toContain('Creations per run');
  expect(text).toContain('Atlas');
  expect(text).toContain('Observation');
  expect(text).toContain('Saved creations');
  expect(text).toContain('Lifecycle history');
  expect(text).toContain('creation_saved');
  expect(text).toContain('Records: 1');
  expect(container.querySelector('[data-manage-hr-audit="creation_saved"]') !== null).toBe(true);
});

test('improve saves a new version with the parent session', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Edit');
  await type('Display name', 'Atlas Prime');
  await click('Save as new version');

  expect(calls.some((call) => call.startsWith('improve:def_atlas:'))).toBe(true);
  expect(calls.find((call) => call.startsWith('improve:'))).toContain('"displayName":"Atlas Prime"');
  expect(calls.some((call) => call === 'observe:def_atlas')).toBe(true);
});

test('restore and retire hit the lifecycle routes', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Restore');
  expect(calls).toContain('rollback:def_atlas:snap_v2');

  await click('Retire');
  await click('Confirm retirement');
  expect(calls).toContain('retire:def_atlas:archive');
});

test('creation sends the proposal and reports the saved outcome', async () => {
  const { client, calls } = createFakeClient();
  await render(client);

  await click('Create through AI HR');
  await type('Agent name', 'reviewer');
  await type('Display name', 'Reviewer');
  await type('Model', 'anthropic/claude');
  await type('Instructions', 'Review every change independently.');
  await click('Create agent');

  const createCall = calls.find((call) => call.startsWith('create:reviewer:'));
  expect(createCall).toBeDefined();
  const recorded = createCall ?? '';
  expect(recorded).toContain('"instructions":"Review every change independently."');
  expect(recorded).toContain('"model":"anthropic/claude"');
  await act(async () => {
    for (let step = 0; step < 40; step += 1) await Promise.resolve();
  });
  expect(container.textContent ?? '').toContain('The new definition was saved.');
});

test('without a parent session lifecycle actions are disabled with a named reason', async () => {
  const { client } = createFakeClient();
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageAiHrPage
          client={client}
          library={{ listDefinitions: async () => [libraryDefinition(), libraryDefinition({ id: 'def_writer', agentName: 'writer', displayName: 'Writer' })] }}
          directory="/repo"
          sessionId={null}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 80; step += 1) await Promise.resolve();
  });

  expect(container.textContent ?? '').toContain('Open or select a chat session');
  const restore = buttonWithText('Restore');
  expect(restore?.disabled).toBe(true);
});
