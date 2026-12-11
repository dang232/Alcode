import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';

let browser: Window;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let fetchSpy: ReturnType<typeof spyOn>;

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
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    return Response.json(url.includes('/config/mcp') ? [] : { home: '/test' });
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { AgentLibraryRequestError } = await import('@/lib/agentLibrary');
const { AgentLibraryPanel } = await import('./AgentLibraryPanel');
type AgentLibraryClient = import('@/lib/agentLibrary').AgentLibraryClient;
type AgentLibraryDefinition = import('@/lib/agentLibrary').AgentLibraryDefinition;
type AgentLibrarySnapshotSummary = import('@/lib/agentLibrary').AgentLibrarySnapshotSummary;
type AgentDefinitionSnapshot = import('@/lib/agentWorkspaceContracts').AgentDefinitionSnapshot;
type AgentEntityEnvelope = import('@/stores/useAgentsStore').AgentEntityEnvelope;

const currentConfig = async (): Promise<AgentEntityEnvelope> => ({
  source: 'md',
  scope: 'user',
  path: '/tmp/builtin.md',
  legacy: false,
  config: {
    system: 'Current builtin instructions',
    model: 'anthropic/claude#fast',
    request: { body: { temperature: 0.3 } },
  },
});

afterEach(async () => {
  await act(async () => root.unmount());
  fetchSpy.mockRestore();
  browser.close();
  container.remove();
});

const outputContract = {
  format: 'markdown' as const,
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};

const makeDefinition = (overrides: Partial<AgentLibraryDefinition>): AgentLibraryDefinition => ({
  version: 1,
  id: 'def_builtin',
  agentName: 'builtin',
  displayName: 'Built-in agent',
  description: 'A built-in agent',
  scope: 'builtin',
  lifecycle: 'active',
  definitionVersion: 3,
  currentSnapshotId: 'snap_current',
  currentSnapshotHash: 'a'.repeat(64),
  tags: ['builtin'],
  domains: ['research'],
  outputContract,
  evaluationStatus: 'unrated',
  createdAt: 1,
  updatedAt: 2,
  isBuiltIn: true,
  readOnly: true,
  ...overrides,
});

const makeSnapshot = (
  definition: AgentLibraryDefinition,
  overrides: Partial<AgentDefinitionSnapshot>,
): AgentDefinitionSnapshot => ({
  version: 1,
  snapshotId: definition.currentSnapshotId,
  definitionId: definition.id,
  definitionVersion: definition.definitionVersion,
  agentName: definition.agentName,
  immutable: true,
  capturedAt: 1_700_000_000_000,
  instructions: 'Current builtin instructions',
  model: { providerID: 'anthropic', modelID: 'claude', variant: 'fast' },
  parameters: { temperature: 0.3 },
  resolution: { model: 'anthropic/claude#fast', provenance: 'override' },
  fallback: { policy: 'none', entries: [] },
  skills: [],
  knowledge: [],
  outputContract,
  tags: definition.tags,
  domains: definition.domains,
  precedence: { order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'], effectiveLayer: 'builtin' },
  sourceConfigHash: 'b'.repeat(64),
  contentHash: definition.currentSnapshotHash,
  ...overrides,
});

const summary = (snapshot: AgentDefinitionSnapshot): AgentLibrarySnapshotSummary => ({
  snapshotId: snapshot.snapshotId,
  definitionId: snapshot.definitionId,
  definitionVersion: snapshot.definitionVersion,
  contentHash: snapshot.contentHash,
  capturedAt: snapshot.capturedAt,
  model: snapshot.model,
  tags: snapshot.tags,
  domains: snapshot.domains,
  sourceConfigHash: snapshot.sourceConfigHash,
});

interface FakeLibraryClient extends AgentLibraryClient {
  calls: string[];
  definitions: AgentLibraryDefinition[];
}

const createFakeClient = (initial: AgentLibraryDefinition[]): FakeLibraryClient => {
  let definitions = initial.map((definition) => ({ ...definition }));
  const calls: string[] = [];
  const find = (id: string): AgentLibraryDefinition => {
    const found = definitions.find((definition) => definition.id === id);
    if (!found) throw new AgentLibraryRequestError(`Definition ${id} not found`, 404, 'definition_not_found');
    return found;
  };
  const replace = (next: AgentLibraryDefinition) => {
    definitions = definitions.map((definition) => (definition.id === next.id ? next : definition));
  };
  const historyFor = (definition: AgentLibraryDefinition): AgentLibrarySnapshotSummary[] => {
    const current = makeSnapshot(definition, {});
    const previous = makeSnapshot(definition, {
      snapshotId: 'snap_v1',
      definitionVersion: 1,
      contentHash: 'd'.repeat(64),
      instructions: 'Historical instructions',
      capturedAt: 1_690_000_000_000,
    });
    return [summary(previous), summary(current)];
  };

  const client: FakeLibraryClient = {
    calls,
    get definitions() {
      return definitions;
    },
    listDefinitions: async () => {
      calls.push('list');
      return definitions.map((definition) => ({ ...definition }));
    },
    listSnapshots: async (id) => {
      calls.push(`snapshots:${id}`);
      const definition = find(id);
      return { definition, snapshots: historyFor(definition) };
    },
    getSnapshot: async (id, snapshotId) => {
      calls.push(`snapshot:${snapshotId}`);
      const definition = find(id);
      if (snapshotId === 'snap_v1') {
        return {
          definition,
          snapshot: makeSnapshot(definition, {
            snapshotId: 'snap_v1',
            definitionVersion: 1,
            contentHash: 'd'.repeat(64),
            instructions: 'Historical instructions',
            capturedAt: 1_690_000_000_000,
          }),
        };
      }
      return { definition, snapshot: makeSnapshot(definition, {}) };
    },
    updateDefinition: async (id, update) => {
      calls.push(`update:${id}:${JSON.stringify(update)}`);
      const current = find(id);
      const next: AgentLibraryDefinition = {
        ...current,
        displayName: update.displayName ?? current.displayName,
        description: update.description ?? current.description,
        tags: update.tags ?? current.tags,
        domains: update.domains ?? current.domains,
      };
      replace(next);
      return next;
    },
    duplicateDefinition: async (id, input) => {
      calls.push(`duplicate:${id}:${input.scope}`);
      const source = find(id);
      const copy = makeDefinition({
        ...source,
        id: 'def_copy',
        agentName: `${source.agentName}-copy`,
        displayName: `${source.displayName} copy`,
        scope: input.scope ?? 'personal',
        isBuiltIn: false,
        readOnly: false,
        currentSnapshotId: 'snap_copy',
        currentSnapshotHash: 'e'.repeat(64),
        tags: [...source.tags],
        domains: [...source.domains],
      });
      definitions = [...definitions, copy];
      return copy;
    },
    overrideDefinition: async (id, config) => {
      calls.push(`override:${id}:${config.system ?? ''}:${config.model ?? ''}`);
      const next = {
        ...find(id),
        scope: 'personal' as const,
        isBuiltIn: false,
        readOnly: false,
        currentSnapshotId: 'snap_override',
        currentSnapshotHash: 'f'.repeat(64),
      };
      replace(next);
      return next;
    },
    setLifecycle: async (id, action) => {
      calls.push(`lifecycle:${action}:${id}`);
      const lifecycle: AgentLibraryDefinition['lifecycle'] = action === 'disable'
        ? 'disabled'
        : action === 'enable' ? 'active' : 'archived';
      const next: AgentLibraryDefinition = { ...find(id), lifecycle };
      replace(next);
      return next;
    },
    rollback: async (id, snapshotId) => {
      calls.push(`rollback:${id}:${snapshotId}`);
      const next = { ...find(id), definitionVersion: find(id).definitionVersion + 1 };
      replace(next);
      return { definition: next, restoredFrom: { snapshotId, contentHash: 'd'.repeat(64) } };
    },
  };
  return client;
};

const renderPanel = async (
  client: AgentLibraryClient,
  onEditCurrent: (agentName: string) => void = () => {},
) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <AgentLibraryPanel
          client={client}
          fetchCurrentConfig={currentConfig}
          onEditCurrent={onEditCurrent}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
  });
};

const buttonWithText = (label: string): HTMLButtonElement | undefined => (
  [...container.querySelectorAll('button')].find((button) => button.textContent?.includes(label))
);

const click = async (label: string) => {
  const button = buttonWithText(label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
  });
};

test('lists every scope and shows the current definition separately from history', async () => {
  const builtIn = makeDefinition({});
  const personal = makeDefinition({
    id: 'def_personal',
    agentName: 'personal-agent',
    displayName: 'Personal agent',
    scope: 'personal',
    isBuiltIn: false,
    readOnly: false,
    currentSnapshotId: 'snap_personal',
    currentSnapshotHash: '1'.repeat(64),
  });
  const project = makeDefinition({
    id: 'def_project',
    agentName: 'project-agent',
    displayName: 'Project agent',
    scope: 'project',
    isBuiltIn: false,
    readOnly: false,
    currentSnapshotId: 'snap_project',
    currentSnapshotHash: '2'.repeat(64),
  });
  const client = createFakeClient([builtIn, personal, project]);
  await renderPanel(client);

  const text = container.textContent ?? '';
  expect(text).toContain('Built-in agent');
  expect(text).toContain('Personal agent');
  expect(text).toContain('Project agent');
  expect(text).toContain('Built-in');
  expect(text).toContain('Personal');
  expect(text).toContain('Project');
  expect(text).toContain('Active');
  expect(text).toContain('Current snapshot id');
  expect(text).toContain('snap_current');
  expect(text).toContain('a'.repeat(64));
  expect(text).toContain('Current builtin instructions');
  expect(text).toContain('anthropic/claude#fast');
  expect(text).toContain('"temperature":0.3');

  await click('Version 1');
  const snapshotText = container.textContent ?? '';
  expect(snapshotText).toContain('Historical snapshot');
  expect(snapshotText).toContain('Historical instructions');
  expect(snapshotText).toContain('d'.repeat(64));
  expect(container.querySelector('textarea')).toBeNull();
  expect(container.querySelector('[aria-label="Display name"]')).toBeNull();

  await click('Back to current definition');
  expect(container.textContent ?? '').toContain('Current definition');
});

test('restoring a historical snapshot calls rollback with that exact version', async () => {
  const personal = makeDefinition({
    id: 'def_personal',
    agentName: 'personal-agent',
    displayName: 'Personal agent',
    scope: 'personal',
    isBuiltIn: false,
    readOnly: false,
    currentSnapshotId: 'snap_personal',
    currentSnapshotHash: '1'.repeat(64),
  });
  const client = createFakeClient([personal]);
  await renderPanel(client);

  await click('Version 1');
  await click('Restore this version');

  expect(client.calls).toContain('rollback:def_personal:snap_v1');
});

test('a built-in is read-only and creates its override from the joined current config', async () => {
  const client = createFakeClient([makeDefinition({})]);
  await renderPanel(client);

  expect(buttonWithText('Edit library details')).toBeUndefined();
  expect(buttonWithText('Disable')).toBeUndefined();
  expect(buttonWithText('Archive')).toBeUndefined();
  expect(container.textContent ?? '').toContain('Built-in definitions are read-only');

  await click('Create personal override');
  expect(client.calls).toContain('override:def_builtin:Current builtin instructions:anthropic/claude#fast');
});

test('duplicate and lifecycle actions call the library routes', async () => {
  const personal = makeDefinition({
    id: 'def_personal',
    agentName: 'personal-agent',
    displayName: 'Personal agent',
    scope: 'personal',
    isBuiltIn: false,
    readOnly: false,
    currentSnapshotId: 'snap_personal',
    currentSnapshotHash: '1'.repeat(64),
  });
  const client = createFakeClient([personal]);
  await renderPanel(client);

  await click('Disable');
  expect(client.calls).toContain('lifecycle:disable:def_personal');
  expect(container.textContent ?? '').toContain('Disabled');

  await click('Enable');
  expect(client.calls).toContain('lifecycle:enable:def_personal');

  await click('Archive');
  expect(client.calls).toContain('lifecycle:archive:def_personal');
  expect(container.textContent ?? '').toContain('Archived');

  await click('Duplicate');
  expect(client.calls).toContain('duplicate:def_personal:personal');
});

test('editing library details sends metadata and never an instructions field', async () => {
  const personal = makeDefinition({
    id: 'def_personal',
    agentName: 'personal-agent',
    displayName: 'Personal agent',
    description: 'Old description',
    scope: 'personal',
    isBuiltIn: false,
    readOnly: false,
    tags: ['research'],
    domains: ['science'],
    currentSnapshotId: 'snap_personal',
    currentSnapshotHash: '1'.repeat(64),
  });
  const client = createFakeClient([personal]);
  await renderPanel(client);

  await click('Edit library details');
  const nameInput = container.querySelector<HTMLInputElement>('[aria-label="Display name"]');
  if (!nameInput) throw new Error('Missing display name field');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setValue) throw new Error('Missing input setter');
  await act(async () => {
    setValue.call(nameInput, 'Renamed agent');
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Save changes');

  const updateCall = client.calls.find((call) => call.startsWith('update:def_personal:'));
  if (!updateCall) throw new Error('Missing update call');
  expect(updateCall).toContain('"displayName":"Renamed agent"');
  expect(updateCall).toContain('"tags":["research"]');
  expect(updateCall).toContain('"domains":["science"]');
  expect(updateCall).not.toContain('system');
});

test('API failures show the status and a specific explanation', async () => {
  const failing = (error: Error): AgentLibraryClient => ({
    listDefinitions: async () => { throw error; },
    listSnapshots: async () => { throw error; },
    getSnapshot: async () => { throw error; },
    updateDefinition: async () => { throw error; },
    duplicateDefinition: async () => { throw error; },
    overrideDefinition: async () => { throw error; },
    setLifecycle: async () => { throw error; },
    rollback: async () => { throw error; },
  });

  await renderPanel(failing(new AgentLibraryRequestError('Model not connected', 422, 'agent_model_unresolved')));
  let alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent ?? '').toContain('Server returned 422.');
  expect(alert?.textContent ?? '').toContain('The model is not available');
  expect(alert?.textContent ?? '').toContain('Model not connected');

  await act(async () => root.unmount());
  root = createRoot(container);
  await renderPanel(failing(new AgentLibraryRequestError('Definition is read-only', 409, 'builtin_read_only')));
  alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent ?? '').toContain('Server returned 409.');
  expect(alert?.textContent ?? '').toContain('read-only');

  await act(async () => root.unmount());
  root = createRoot(container);
  await renderPanel(failing(new AgentLibraryRequestError('Definition not found', 404, 'definition_not_found')));
  alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent ?? '').toContain('Server returned 404.');
  expect(alert?.textContent ?? '').toContain('no longer exists');
});
