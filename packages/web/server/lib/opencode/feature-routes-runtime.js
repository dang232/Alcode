import { registerFsRoutes } from '../fs/routes.js';
import { createRipgrepResolver } from '../fs/ripgrep.js';
import { registerEnvironmentRoutes } from '../environment/routes.js';
import { registerQuotaRoutes } from '../quota/routes.js';
import { createTokenpanelQuotaRuntime } from '../tokenpanel/tokenpanel-quota.js';
import { createTokenpanelPlanRuntime } from '../tokenpanel/tokenpanel-plan.js';
import { createTokenpanelEntitlementsRuntime } from '../tokenpanel/tokenpanel-entitlements.js';
import { sharedUserTokenStore } from '../user-tokens/user-token-store.js';
import { registerSmallModelRoutes } from '../small-model/routes.js';
import { registerWalkthroughRoutes } from '../walkthrough/routes.js';
import { registerSessionGoalRoutes } from '../session-goal/routes.js';
import { registerSessionWarmingRoutes } from '../session-warming/routes.js';
import { setWarmingDuration, setWarmingEnabled } from './websearch-config.js';
import { registerSourceControlRoutes } from '../source-control/routes.js';
import { registerLinearRoutes } from '../linear/routes.js';
import { registerGuestRoutes } from '../guests/routes.js';
import { registerBuiltInGuests } from '../guests/catalog.js';
import { extensionsPersistPath } from '../guests/persist.js';
import { registerGitRoutes } from '../git/routes.js';
import { registerDevServerRoutes } from '../dev-servers/routes.js';
import { registerMagicPromptRoutes } from '../magic-prompts/routes.js';
import { registerSessionFoldersRoutes } from '../session-folders/routes.js';
import { registerProjectContextRoutes } from '../project-context/routes.js';
import { registerProjectDirectoryRoutes, registerProjectSetupRoutes } from '../projects/routes.js';
import { registerAgentMemoryRoutes } from '../agent-memory/routes.js';
import { registerCodeGraphRoutes } from '../code-graph/routes.js';
import { registerRunGraphRoutes } from '../run-graph/routes.js';
import { registerSessionKnowledgeRoutes } from '../session-knowledge/routes.js';
import { registerMessageSearchRoutes } from '../message-search/routes.js';
import { registerPermissionAutoAcceptRoutes } from '../permission-auto-accept/runtime.js';
import { registerMessageQueueRoutes } from '../message-queue/runtime.js';
import { registerRoutingPromptRewrite, registerRoutingRoutes } from '../routing/routes.js';
import { registerConfigEntityRoutes } from './config-entity-routes.js';
import { createAgentLibrary } from '../agent-workspace/library.js';
import { createAiHrService } from '../agent-workspace/ai-hr.js';
import { createAgentFactory } from '../agent-workspace/factory.js';
import { createAgentLifecycle } from '../agent-workspace/lifecycle.js';
import { registerAgentLibraryRoutes } from '../agent-workspace/routes.js';
import { registerAgentLifecycleRoutes } from '../agent-workspace/lifecycle-routes.js';
import { createWorkspaceTeamRegistry } from '../agent-workspace/teams.js';
import { registerWorkspaceTeamRoutes } from '../agent-workspace/teams-routes.js';
import { startRoomFormWatch } from '../agent-workspace/room-form-watch.js';
import { createWorkspaceRunViewService, registerWorkspaceRunViewRoutes } from '../agent-workspace/run-view.js';
import { createWorkspaceUsageService } from '../agent-workspace/usage.js';
import { registerWorkspaceApprovalRoutes } from '../agent-workspace/approvals-routes.js';
import { registerWorkspaceUsageRoutes } from '../agent-workspace/usage-routes.js';
import { createWorkspaceWorkflowRegistry } from '../agent-workspace/workflows.js';
import { installBusinessOpsPack } from '../agent-workspace/business-ops-pack.js';
import { installFinancePack } from '../agent-workspace/finance-pack.js';
import { installMarketingPack } from '../agent-workspace/marketing-pack.js';
import { installResearchPack } from '../agent-workspace/research-pack.js';
import { installSoftwarePack } from '../agent-workspace/software-pack.js';
import { registerWorkspaceWorkflowRoutes } from '../agent-workspace/workflows-routes.js';
import {
  WORKSPACE_CONTROLLER_ERROR_CODES,
  createWorkspaceController,
} from '../agent-workspace/controller.js';
import { createWorkspaceAnchorSession } from '../agent-workspace/sessions.js';
import { registerWorkspaceStartRoutes } from '../agent-workspace/runs-routes.js';
import { registerSettingsUtilityRoutes } from './core-routes.js';
import { registerProjectIconRoutes } from './project-icon-routes.js';
import { registerScheduledTaskRoutes } from '../scheduled-tasks/routes.js';
import { createTrackedItemsService } from '../tracked-items/service.js';
import { createProviderReadCache } from '../provider-read-cache/index.js';
import { createTrackedItemReaders } from '../tracked-items/readers.js';
import { createTrackedItemsPersistence } from '../tracked-items/persistence.js';
import { registerTrackedItemsRoutes } from '../tracked-items/routes.js';
import { registerAlcodeSessionRoutes } from '../alcode-sessions/routes.js';
import { createOpenCodeClient } from '../alcode-sessions/opencode-client.js';
import { registerCapabilityRoutes } from '../capability-api/index.js';
import { createTaskHostProxy } from '../capability-api/task-proxy.js';
import { createTaskOutputProxy } from '../capability-api/task-output-proxy.js';
import { resolveAllowedAgents, resolveCapabilityToken, resolveEffectiveAllowedAgents } from '../capability-api/runtime.js';
import { registerAlcodeControlRoutes } from '../alcode-control/routes.js';
import { registerMarkdownImageGrantRoutes } from '../markdown-image-grants/routes.js';
import { registerSkillRoutes } from './skill-routes.js';
import { registerPluginRoutes } from './plugin-routes.js';
import { getNpmInfo, clearCache as clearNpmCache } from './npm-registry.js';
import { parseNpmSpec, parsePathSpec, isExactSemver } from './plugin-spec.js';
import { registerOpenCodeRoutes } from './routes.js';
import { getProviderSources, removeProviderConfig, upsertProviderConfig } from './providers.js';
import { getAgentSources, getAgentConfig, getAgentPermissions, createAgent, updateAgent, deleteAgent, listDisabledAgents } from './agents.js';
import { getCommandSources, getCommandConfig, createCommand, updateCommand, deleteCommand } from './commands.js';
import { listMcpConfigs, getMcpConfig, createMcpConfig, updateMcpConfig, deleteMcpConfig } from './mcp.js';
import { listSnippets, getSnippet, createSnippet, updateSnippet, deleteSnippet, expandSnippets } from './snippets.js';
import {
  listPluginEntries,
  getPluginEntry,
  createPluginEntry,
  updatePluginEntry,
  deletePluginEntry,
  listPluginDirFiles,
  readPluginDirFile,
  writePluginDirFile,
  deletePluginDirFile,
  encodePluginId,
  decodePluginId,
} from './plugins.js';
import { SKILL_DIR, SKILL_SCOPE, readSkillSupportingFile, writeSkillSupportingFile, deleteSkillSupportingFile, writeMdFile } from './shared.js';
import { getSkillSources, discoverSkills, mergeDiscoveredSkills, createSkill, updateSkill, deleteSkill, renameSkill, isManagedSkillPath } from './skills.js';
import { getCuratedSkillsSources } from '../skills-catalog/curated-sources.js';
import { createEngineSkillCatalog } from '../skills-catalog/engine-skills.js';
import { createOmoSkillCatalog } from '../skills-catalog/omo-skills.js';
import { getCacheKey, scanWithCache } from '../skills-catalog/cache.js';
import { parseSkillRepoSource } from '../skills-catalog/source.js';
import { scanSkillsRepository } from '../skills-catalog/scan.js';
import { installSkillsFromRepository } from '../skills-catalog/install.js';
import { fetchGitHubRepoMetas } from '../skills-catalog/github-meta.js';
import crypto from 'node:crypto';
import { getGitHubAuthByAccountId } from '../github/auth.js';
import { getGitHubCliCredential } from '../github/octokit.js';
import { createSourceControlAuthStore } from '../gitlab/auth-storage.js';
import { refreshGitLabAccessToken, resolveGitLabClientId } from '../gitlab/device-flow.js';
import { createGitCredentialResolver, createHttpsCredentialReference, parseGitCredentialReference } from '../git/credential-resolver.js';
import { createGitRepositoryCredentialRuntime } from '../git/repository-credential-runtime.js';
import { managedSshCommand } from '../git/network-operations.js';
import { createNetworkOperations, createTrustedDirectoriesConfig } from '../git/network-operations.js';
import { createManagedSshCredentialStore } from '../git/ssh-credential-storage.js';
import { createManagedSshInventory } from '../git/credentials.js';
import { createContributorProvenanceStore } from '../git/contributor-provenance-storage.js';
import { createGitNetworkOperationStore } from '../git/network-operation-storage.js';
import { readEffectiveGitTransportRevision } from '../git/transport-config.js';
import { completeWorktreeCheckoutHydration, configureRepositoryTransport } from '../git/service.js';
import { createPrivateRepositoryIdentityResolver } from '../source-control/repository-identity.js';
import { createSourceControlAuditStore } from '../source-control/audit-storage.js';

export const createFeatureRoutesRuntime = (dependencies) => {
  const {
    clientReloadDelayMs,
    resolveTaskHost,
    onWorkspaceControllerReady = null,
  } = dependencies;
  const gitRuntimeIdentity = Object.freeze({
    id: `server_${crypto.randomUUID()}`,
    platform: process.env.ALCODE_RUNTIME === 'desktop' ? 'desktop' : 'web',
  });

  let quotaProviders = null;
  const getQuotaProviders = async () => {
    if (!quotaProviders) {
      quotaProviders = await import('../quota/index.js');
    }
    return quotaProviders;
  };

  let smallModelService = null;
  const getSmallModelService = async () => {
    if (!smallModelService) {
      smallModelService = await import('../small-model/index.js');
    }
    return smallModelService;
  };

  let walkthroughService = null;
  let walkthroughBindingService = null;
  let gitRepositoryCredentialRuntime = null;
  let networkOperations = null;
  let gitWorktreeCreation = null;
  const getWalkthroughService = async () => {
    if (!walkthroughService) {
      const [service, pullRequest] = await Promise.all([
        import('../walkthrough/index.js'),
        import('../walkthrough/pull-request.js'),
      ]);
      walkthroughService = {
        ...service,
        // Forward only the request options by name: the remaining slots are
        // dependency overrides and must not be reachable from a route.
        getPullRequestDiff: (directory, number, readContext, { allowEmpty, sourceRepo } = {}) => pullRequest.getPullRequestDiff(
          directory,
          number,
          readContext,
          {
            allowEmpty,
            sourceRepo,
            onAccountUnavailable: walkthroughBindingService?.accountUnavailable,
            readGitLabChangeRequestPatch: walkthroughBindingService?.readGitLabChangeRequestPatch,
          },
        ),
        getPullRequestFileContents: (directory, number, readContext, { path, previousPath, status, sourceRepo }) => pullRequest.getPullRequestFileContents(
          directory,
          number,
          readContext,
          {
            path,
            previousPath,
            status,
            sourceRepo,
            onAccountUnavailable: walkthroughBindingService?.accountUnavailable,
            readGitLabChangeRequestFile: walkthroughBindingService?.readGitLabChangeRequestFile,
          },
        ),
      };
    }
    return walkthroughService;
  };

  const hydrateBoundCheckout = async ({ directory, parentDirectory, parentRemoteName }) => {
    if (!(networkOperations?.hydrateBoundCheckout instanceof Function)
      || !(walkthroughBindingService?.get instanceof Function)) {
      throw Object.assign(new Error('Worktree checkout hydration is unavailable'), {
        code: 'RUNTIME_UNSUPPORTED',
      });
    }
    // An unbound repository hydrates through the machine's own Git for every
    // remote, the same way it pushes; its authority is the unbound revision.
    const bindingRead = await walkthroughBindingService.get(parentDirectory);
    const repositoryAuthority = {
      repositoryId: bindingRead.repository.repositoryId,
      bindingRevision: bindingRead.revision,
      configRevision: bindingRead.repository.configRevision,
    };
    return networkOperations.hydrateBoundCheckout({
      directory,
      parentRemoteName,
      repositoryAuthority,
    });
  };

  /**
   * A worktree from a pull or merge request given by number, the same kind
   * the New worktree dialog makes: the server reads the change request with
   * the project's own account and creates the worktree through the Git
   * routes' contributor pipeline. `name` and `branchName` default to the
   * change request's head branch.
   */
  const createChangeRequestWorktree = async ({ directory, number, name, branchName }) => {
    if (!(gitWorktreeCreation?.createWorktree instanceof Function)
      || !(walkthroughBindingService?.resolveChangeRequestWorktreeSource instanceof Function)) {
      throw Object.assign(new Error('Worktrees from pull requests are unavailable'), {
        code: 'RUNTIME_UNSUPPORTED', status: 501,
      });
    }
    const { headBranch, sourceRequest } = await walkthroughBindingService.resolveChangeRequestWorktreeSource({ directory, number });
    const branch = branchName || headBranch;
    return gitWorktreeCreation.createWorktree(directory, {
      mode: 'existing',
      branchName: branch,
      worktreeName: name || branch,
      changeRequestSource: sourceRequest,
    });
  };

  const registerRoutes = async (app, routeDependencies) => {
    const {
      uiAuthController,
      messageSearchRuntime,
      sessionWarmingRuntime,
      crypto,
      fs,
      os,
      path,
      fsPromises,
      spawn,
      resolveGitBinaryForSpawn,
      createFsSearchRuntime,
      alcodeDataDir,
      onGuestDeactivated,
      surfaceViewerHeaders,
      alcodeUserConfigRoot,
      managedChatsRoot,
      normalizeDirectoryPath,
      resolveProjectDirectory,
      resolveOptionalProjectDirectory,
      validateDirectoryPath,
      readCustomThemesFromDisk,
      saveImportedTheme,
      deleteImportedTheme,
      refreshOpenCodeAfterConfigChange,
      refreshManagedAgentsForChild,
      getOpenCodeResolutionSnapshot,
      getOpenCodeUpgradeCapability,
      upgradeOpenCodeCli,
      getOpenCodeCompatibility,
      installOpenCodeV2,
      formatSettingsResponse,
      readSettingsFromDisk,
      readSettingsFromDiskMigrated,
      persistSettings,
      sanitizeProjects,
      sanitizeSkillCatalogs,
      isUnsafeSkillRelativePath,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      getOpenCodePort,
      getOwnPorts,
      devServerScanner,
      buildAugmentedPath,
      environmentStore,
      environmentRuntime,
      listConfiguredProjects,
      projectConfigRuntime,
      projectContextRuntime,
      agentMemoryRuntime,
      isAgentMemoryEnabled,
      codeGraphRuntime,
      sessionKnowledgeRuntime,
      scheduledTasksRuntime,
      scheduledTaskService,
      alcodeSessionService,
      alcodeControlService,
      waitForOpenCodeReady,
      getAlcodeEventClients,
      writeSseEvent,
      broadcastGlobalUiEvent,
      emitSessionCreatedEvent,
      permissionAutoAcceptRuntime,
      worktreeBootstrapStore,
      messageQueueRuntime,
      routingRuntime,
      globalEventHub,
      alcodeVersion,
      getWorkspaceUsageService,
      getWorkspaceRunViewService,
    } = routeDependencies;

    // The library index is global, but the effective agent config depends on
    // the project layer. One store per project directory keeps each request's
    // initialize/sync cache honest without creating a second index.
    const agentLibraries = new Map();
    const getAgentLibrary = (projectDirectory) => {
      const key = projectDirectory ?? '';
      let library = agentLibraries.get(key);
      if (!library) {
        library = createAgentLibrary({ dataDir: alcodeDataDir, projectDirectory });
        agentLibraries.set(key, library);
      }
      return library;
    };

    // A team record is global, but its pinned agent snapshots resolve through
    // the request's project layer, exactly like the Agent Library routes.
    const teamRegistries = new Map();
    const teamRegistryFor = (projectDirectory) => {
      const key = projectDirectory ?? '';
      let registry = teamRegistries.get(key);
      if (!registry) {
        registry = createWorkspaceTeamRegistry({
          dataDir: alcodeDataDir,
          agentLibrary: getAgentLibrary(projectDirectory),
        });
        teamRegistries.set(key, registry);
      }
      return registry;
    };

    // Workflow records are global too; stage routing resolves through the
    // request's project-layer agent library when it names a definition.
    const workflowRegistries = new Map();
    const workflowRegistryFor = (projectDirectory) => {
      const key = projectDirectory ?? '';
      let registry = workflowRegistries.get(key);
      if (!registry) {
        registry = createWorkspaceWorkflowRegistry({
          dataDir: alcodeDataDir,
          agentLibrary: getAgentLibrary(projectDirectory),
        });
        workflowRegistries.set(key, registry);
      }
      return registry;
    };

    // Install the built-in packs once, before the first team/workflow request
    // returns records. The installs share one library and both registries, run
    // sequentially to keep one lock order, and a failed install is retried on
    // the next request and surfaces as the request error instead of a silently
    // missing pack.
    let workspacePackInstall = null;
    const ensureWorkspacePack = () => {
      if (!workspacePackInstall) {
        workspacePackInstall = (async () => {
          // The workspace provisions its own agents from the pack roles. A
          // configured workspace default model wins over the model each pack
          // role inherits from its catalog analogue.
          const settings = await readSettingsFromDiskMigrated().catch(() => null);
          const defaultModel = settings?.workspaceSettings?.defaultModel;
          const software = await installSoftwarePack({
            agentLibrary: getAgentLibrary(undefined),
            teamRegistry: teamRegistryFor(undefined),
            workflowRegistry: workflowRegistryFor(undefined),
            defaultModel,
          });
          const marketing = await installMarketingPack({
            agentLibrary: getAgentLibrary(undefined),
            teamRegistry: teamRegistryFor(undefined),
            workflowRegistry: workflowRegistryFor(undefined),
            defaultModel,
          });
          const finance = await installFinancePack({
            agentLibrary: getAgentLibrary(undefined),
            teamRegistry: teamRegistryFor(undefined),
            workflowRegistry: workflowRegistryFor(undefined),
            defaultModel,
          });
          const research = await installResearchPack({
            agentLibrary: getAgentLibrary(undefined),
            teamRegistry: teamRegistryFor(undefined),
            workflowRegistry: workflowRegistryFor(undefined),
            defaultModel,
          });
          const businessOps = await installBusinessOpsPack({
            agentLibrary: getAgentLibrary(undefined),
            teamRegistry: teamRegistryFor(undefined),
            workflowRegistry: workflowRegistryFor(undefined),
            defaultModel,
          });
          return { software, marketing, finance, research, businessOps };
        })().catch((error) => {
          workspacePackInstall = null;
          throw error;
        });
      }
      return workspacePackInstall;
    };

    const getTeamRegistry = async (projectDirectory) => {
      const registry = teamRegistryFor(projectDirectory);
      await ensureWorkspacePack();
      return registry;
    };

    const getWorkflowRegistry = async (projectDirectory) => {
      const registry = workflowRegistryFor(projectDirectory);
      await ensureWorkspacePack();
      return registry;
    };

    registerSettingsUtilityRoutes(app, {
      readCustomThemesFromDisk,
      saveImportedTheme,
      deleteImportedTheme,
      refreshOpenCodeAfterConfigChange,
      clientReloadDelayMs,
    });

    registerPermissionAutoAcceptRoutes(app, permissionAutoAcceptRuntime);
    registerMessageQueueRoutes(app, messageQueueRuntime);
    registerRoutingRoutes(app, routingRuntime);
    // Before the generic OpenCode proxy: swallows the `alcode/auto` model
    // switch and routes the sends that follow it.
    registerRoutingPromptRewrite(app, routingRuntime);

    registerOpenCodeRoutes(app, {
      crypto,
      clientReloadDelayMs,
      getOpenCodeResolutionSnapshot,
      getOpenCodeUpgradeCapability,
      upgradeOpenCodeCli,
      getOpenCodeCompatibility,
      installOpenCodeV2,
      formatSettingsResponse,
      readSettingsFromDiskMigrated,
      persistSettings,
      resolveProjectDirectory,
      getProviderSources,
      removeProviderConfig,
      upsertProviderConfig,
      refreshOpenCodeAfterConfigChange,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
    });

    registerProjectIconRoutes(app, {
      fsPromises,
      path,
      crypto,
      alcodeDataDir,
      sanitizeProjects,
      readSettingsFromDiskMigrated,
      persistSettings,
      createFsSearchRuntime,
      spawn,
      resolveGitBinaryForSpawn,
    });

    registerScheduledTaskRoutes(app, {
      readSettingsFromDiskMigrated,
      sanitizeProjects,
      projectConfigRuntime,
      scheduledTasksRuntime,
      scheduledTaskService,
      getAlcodeEventClients,
      writeSseEvent,
    });

    registerAlcodeSessionRoutes(app, {
      readSettingsFromDiskMigrated,
      sanitizeProjects,
      validateDirectoryPath,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      waitForOpenCodeReady,
      emitSessionCreatedEvent,
      sessionService: alcodeSessionService,
    });

    registerAlcodeControlRoutes(app, { controlService: alcodeControlService });

    const taskHostNow = () => resolveTaskHost?.() ?? (process.env.ALCODE_TASK_HOST_URL
      ? { url: process.env.ALCODE_TASK_HOST_URL, token: resolveCapabilityToken() }
      : undefined);
    // The bearer the plugin sends is the capability token this server publishes in the descriptor. A resolver keeps the
    // surface mounted from boot (401 until a token exists) and authorizes against that same token; without `token` the
    // registration returns early and every capability route answers 404.
    const capabilityClient = ({ directory }) => createOpenCodeClient({
      // buildOpenCodeUrl requires a path; calling it bare throws inside the authorizer's try, which
      // reads as FORBIDDEN for every parent. Same form the session metadata store uses.
      baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
      headers: getOpenCodeAuthHeaders(),
      directory,
    });
    const allowedAgents = resolveEffectiveAllowedAgents(process.env);
    const capabilityOptions = {
      token: () => resolveCapabilityToken(),
      boundParent: () => taskHostNow()?.sessionId,
      hostState: () => taskHostNow()?.state,
      ensureHostLive: () => taskHostNow()?.ensureLive?.(),
      resolveDefaultModel: () => taskHostNow()?.defaultModel?.(),
      waitReady: () => taskHostNow()?.waitReady?.(),
      taskStarter: async (request) => {
        const host = taskHostNow();
        if (host === undefined) throw new Error('no task host is available');
        const options = { url: host.url, token: host.token };
        if (host.sessionId !== undefined) options.parentSessionID = host.sessionId;
        return createTaskHostProxy(options)(request);
      },
      taskOutput: async (request) => {
        const host = taskHostNow();
        if (host === undefined) throw new Error('no task host is available');
        const options = { url: host.url, token: host.token };
        if (host.sessionId !== undefined) options.parentSessionID = host.sessionId;
        return createTaskOutputProxy(options)(request);
      },
      createClient: capabilityClient,
      // One watch, one wake. The agent names a command and a filter; the server runs it, and the matching line is
      // posted into the caller's session as a message, which is what ends the wait. Polling with sleeps is what this
      // replaces: the model gets one tool call and one notification instead of a turn per interval.
      runMonitor: async ({ sessionID, command, filter, timeoutMs, directory }) => {
        if (typeof command !== 'string' || command.trim().length === 0) throw new Error('a monitor needs a command');
        const { spawn } = await import('node:child_process');
        const escaped = typeof filter === 'string' && filter.trim().length > 0 ? filter.trim() : null;
        const child = spawn(command, { shell: true, windowsHide: true, cwd: directory });
        let settled = false;
        const deadline = setTimeout(() => finish('the monitor ran out of time without a match'), Math.min(Math.max(timeoutMs ?? 600000, 1000), 1800000));
        const finish = async (line) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          try { child.kill(); } catch {}
          try {
            const client = await capabilityClient({ directory });
            await client.session.prompt({ sessionID, text: `[monitor] ${line}` });
          } catch (error) {
            console.warn('[capability] monitor wake failed', { sessionID, error: error instanceof Error ? error.message : String(error) });
          }
        };
        const onLine = (chunk) => {
          for (const line of String(chunk).split(/\r?\n/)) {
            if (line.trim().length === 0) continue;
            if (escaped === null || new RegExp(escaped).test(line)) void finish(line.slice(0, 500));
          }
        };
        child.stdout?.on('data', onLine);
        child.stderr?.on('data', onLine);
        // 'close' (not 'exit') is when stdio has fully drained: on Windows 'exit' fires before the last
        // chunk reaches us, which silently ate the matching line and surfaced only the exit notice.
        let buffer = '';
        child.stdout?.on('data', (chunk) => { buffer += String(chunk); });
        child.on('close', (code) => {
          if (settled) return;
          for (const line of buffer.split(/\r?\n/)) {
            if (line.trim().length === 0) continue;
            if (escaped === null || new RegExp(escaped).test(line)) { void finish(line.slice(0, 500)); return; }
          }
          void finish(`the monitor command exited with code ${code ?? 'null'}`);
        });
        child.on('error', (error) => { if (!settled) void finish(`the monitor could not start: ${error.message}`); });
        return { accepted: true };
      },
      // The parent reads a delegated child through the engine's own authenticated message endpoint, exactly the
      // data the UI renders. A 404 means the session is gone; every other failure is reported, never read as empty.
      readSession: async ({ sessionID, directory }) => {
        // The engine's JSON API lives under /api; the bare /session path falls through to the app SPA and
        // parsing that HTML is what surfaced as SESSION_READ_FAILED.
        const url = buildOpenCodeUrl(`/session/${encodeURIComponent(sessionID)}/message`, 'api');
        const headers = getOpenCodeAuthHeaders();
        const response = await globalThis.fetch(url, { headers: directory === undefined ? headers : { ...headers, 'x-opencode-directory': directory } });
        if (response.status === 404) return { kind: 'missing', reason: 'No such session.' };
        if (!response.ok) throw new Error(`the engine answered ${response.status}`);
        const payload = await response.json();
        // Engine shape (measured 2026-11-20): { data: [{ type: "user"|"assistant"|"idle", text?, content? }], cursor }.
        // Older wrappers have shipped the list bare or under items/messages, so accept those too.
        const list = Array.isArray(payload)
          ? payload
          : Array.isArray(payload?.data)
            ? payload.data
            : Array.isArray(payload?.items)
              ? payload.items
              : Array.isArray(payload?.messages)
                ? payload.messages
                : [];
        const textOf = (entry) => {
          if (typeof entry?.text === 'string') return entry.text;
          const content = entry?.content;
          if (typeof content === 'string') return content;
          if (Array.isArray(content)) {
            return content
              .filter((part) => typeof part?.text === 'string')
              .map((part) => part.text)
              .join('\n');
          }
          return '';
        };
        const messages = list
          .map((entry) => {
            const role = typeof entry?.type === 'string' ? entry.type : typeof entry?.role === 'string' ? entry.role : 'unknown';
            // finish tells a completed turn ("stop") from mid-run narration ("tool-calls"); the answer is the
            // last stop, not simply the last text.
          const finish = typeof entry?.finish === 'string' ? entry.finish : undefined;
          return finish === undefined ? { role, text: textOf(entry) } : { role, text: textOf(entry), finish };
          })
          .filter((message) => message.role === 'user' || message.role === 'assistant');
        // A tool call carries its own evidence: the command it ran and what came back. Text alone cannot check a
        // claim such as "the drive does not exist", so every tool part is returned with its input and output capped.
        const clampText = (value, limit) => {
          const text = String(value ?? '');
          return text.length > limit ? `${text.slice(0, limit)}… [${text.length - limit} more characters]` : text;
        };
        const outputOf = (state) => {
          if (Array.isArray(state?.content)) return state.content.map((part) => part?.text ?? '').join('\n');
          return state?.content ?? state?.output ?? '';
        };
        const tools = [];
        for (const entry of list) {
          if (!Array.isArray(entry?.content)) continue;
          for (const part of entry.content) {
            if (part?.type !== 'tool') continue;
            const state = part.state ?? {};
            tools.push({
              name: part.name ?? 'unknown',
              callID: part.id,
              status: state.status,
              input: clampText(JSON.stringify(state.input ?? {}), 600),
              output: clampText(outputOf(state), 2000),
            });
          }
        }
        return { kind: 'status', messages, tools };
      },
    };
    // An empty list is a policy (refuse every named agent), not an absent one.
    if (allowedAgents !== undefined) capabilityOptions.allowedAgents = allowedAgents;
    registerCapabilityRoutes(app, capabilityOptions);

    registerMarkdownImageGrantRoutes(app, {
      fsPromises,
      path,
      crypto,
      validateDirectoryPath,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
    });

    const aiHrServices = new Map();
    const getAiHr = (projectDirectory) => {
      const key = projectDirectory ?? '';
      let service = aiHrServices.get(key);
      if (!service) {
        service = createAiHrService({
          library: getAgentLibrary(projectDirectory),
          openCodeSessionClient: capabilityClient,
          workspaceDirectory: projectDirectory ?? null,
        });
        aiHrServices.set(key, service);
      }
      return service;
    };

    // The workspace start route owns the one production controller per
    // project directory. Its state root is the server data dir; without a
    // planner it still serves built-in teams because those runs materialize
    // from their versioned workflow and never call the planner.
    const workspaceStateDir = path.join(alcodeDataDir, 'agent-workspace');
    const workspaceControllers = new Map();
    const workspaceUsageServices = new Map();
    const plannerUnavailable = async () => {
      const error = new Error(
        'no workspace planner is configured; start a built-in team/workflow instead',
      );
      error.code = WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable;
      throw error;
    };
    const teamHostClientFor = (directory) => ({
      session: {
        synthetic: async (input = {}) => {
          const client = await capabilityClient({ directory: input?.query?.directory ?? directory });
          return client.session.synthetic(input);
        },
        interrupt: async (input = {}) => {
          const client = await capabilityClient({ directory: input?.query?.directory ?? directory });
          return client.session.interrupt(input);
        },
      },
    });
    // The run-scoped accounting service (usage.js) is created beside the
    // controller it enforces: the controller consults it before every member
    // admission, so a configured token/cost cap stops the run instead of
    // being recorded and ignored. Sessions are read through the same
    // capability client the controller runs on.
    const getUsageService = (projectDirectory) => {
      const usageKey = projectDirectory ?? '';
      let service = workspaceUsageServices.get(usageKey);
      if (service === undefined) {
        service = createWorkspaceUsageService({
          stateDir: workspaceStateDir,
          readSession: async (sessionID) => {
            const client = await capabilityClient({ directory: projectDirectory });
            return client.session.get({ sessionID });
          },
          readMessages: async (sessionID) => {
            const client = await capabilityClient({ directory: projectDirectory });
            const response = await client.message.list({ sessionID, limit: 200 });
            return response?.data ?? response ?? [];
          },
        });
        workspaceUsageServices.set(usageKey, service);
      }
      return service;
    };
    const getWorkspaceController = async (projectDirectory) => {
      const key = projectDirectory ?? '';
      let controller = workspaceControllers.get(key);
      if (controller === undefined) {
        await ensureWorkspacePack();
        controller = createWorkspaceController({
          stateDir: workspaceStateDir,
          workspaceDirectory: projectDirectory,
          openCodeSessionClient: capabilityClient,
          teamHostClient: teamHostClientFor(projectDirectory),
          planner: plannerUnavailable,
          ports: {
            isKnownAgent: (agentName) => typeof agentName === 'string' && agentName.length > 0,
            isCategoryResolvable: () => false,
          },
          teamRegistry: teamRegistryFor(projectDirectory),
          workflowRegistry: workflowRegistryFor(projectDirectory),
          agentLibrary: getAgentLibrary(projectDirectory),
          aiHr: getAiHr(projectDirectory),
          usageService: getUsageService(projectDirectory),
        });
        workspaceControllers.set(key, controller);
      }
      return controller;
    };
    // The control action that hires a specialist needs the same controller
    // instance the run surfaces use; hand the getter out once.
    if (typeof onWorkspaceControllerReady === 'function') {
      onWorkspaceControllerReady(getWorkspaceController);
    }
    const resolveWorkspaceDirectory = async ({ directory, projectId, settings } = {}) => {
      const snapshot = settings ?? await readSettingsFromDiskMigrated();
      const projects = sanitizeProjects(snapshot?.projects || []);
      if (projectId !== undefined && projectId !== null && projectId !== '') {
        const project = projects.find((entry) => entry.id === projectId);
        if (!project?.path) return { error: 'Project not found' };
        const validated = await validateDirectoryPath(project.path);
        if (!validated.ok) return { error: validated.error || 'Invalid project directory' };
        return { directory: validated.directory, projectId };
      }
      if (directory !== undefined && directory !== null && directory !== '') {
        const validated = await validateDirectoryPath(directory);
        if (!validated.ok) return { error: validated.error || 'Invalid directory' };
        return { directory: validated.directory };
      }
      return { error: 'a directory or project is required' };
    };

    registerAgentLibraryRoutes(app, {
      resolveOptionalProjectDirectory,
      getLibrary: getAgentLibrary,
      getAiHr,
    });

    const lifecycleServices = new Map();
    const getLifecycle = (projectDirectory) => {
      const key = projectDirectory ?? '';
      let service = lifecycleServices.get(key);
      if (!service) {
        const library = getAgentLibrary(projectDirectory);
        const factory = createAgentFactory({
          dataDir: alcodeDataDir,
          library,
          openCodeSessionClient: capabilityClient,
        });
        service = createAgentLifecycle({
          dataDir: alcodeDataDir,
          library,
          factory,
          aiHr: getAiHr(projectDirectory),
          openCodeSessionClient: capabilityClient,
          workspaceDirectory: projectDirectory ?? null,
        });
        lifecycleServices.set(key, service);
      }
      return service;
    };

    registerAgentLifecycleRoutes(app, {
      resolveOptionalProjectDirectory,
      getLifecycle,
    });

    registerWorkspaceTeamRoutes(app, {
      resolveOptionalProjectDirectory,
      getTeamRegistry,
    });

    // The workspace usage/cap service is supplied by the coordinator that owns
    // the controller's stateDir; without it the route stays absent instead of
    // reading a guessed root.
    if (getWorkspaceUsageService instanceof Function) {
      registerWorkspaceUsageRoutes(app, { getUsageService: getWorkspaceUsageService });
    }

    // Like usage, the run view reads the coordinator-owned team state root.
    // The coordinator never supplied that service, so the route stayed absent
    // and every run view 404'd while the run itself was live. Fall back to
    // this module's own workspace state root — the same root the controller
    // writes — instead of guessing, and keep a coordinator override working
    // when one is ever supplied.
    const getWorkspaceRunViewServiceOrRoot = getWorkspaceRunViewService instanceof Function
      ? getWorkspaceRunViewService
      : async () => createWorkspaceRunViewService({ stateDir: workspaceStateDir });
    registerWorkspaceRunViewRoutes(app, {
      getViewService: getWorkspaceRunViewServiceOrRoot,
      resolveOptionalProjectDirectory,
    });

    // Consequential actions (push/merge/deploy/send/pay/trade/destructive data changes) are gated
    // by the shared host approval authority. The route exists only with the host auth guard, the
    // verified-subject reader and the existing UI broadcaster, so an unwired deployment cannot
    // record an approver or silently skip the approval event.
    if (uiAuthController !== undefined && broadcastGlobalUiEvent instanceof Function) {
      registerWorkspaceApprovalRoutes(app, {
        requireAuth: uiAuthController.requireAuth,
        resolveRequestAlcoreSub: (req) => uiAuthController.resolveRequestAlcoreSub?.(req) ?? '',
        resolveOptionalProjectDirectory,
        emitEvent: broadcastGlobalUiEvent,
      });
    }

    registerWorkspaceWorkflowRoutes(app, {
      resolveOptionalProjectDirectory,
      getWorkflowRegistry,
    });

    // Registered after the same /api guard as every other feature route.
    const promptRoomSession = async ({ sessionId, text, delivery, directory }) => {
      // capabilityClient is a factory: calling it yields the engine client. Using
      // it as if it were the client threw "reading 'prompt'" for every room line.
      // The sweep and the room wake run outside a request, so the directory is
      // optional and the engine-wide client is the correct fallback; asking the
      // request-scoped resolver for one here threw on every timer tick.
      const client = await capabilityClient(
        typeof directory === 'string' && directory.length > 0 ? { directory } : {},
      );
      return client.session.prompt({
        sessionID: sessionId,
        text: `[room] ${text}`,
        delivery,
      });
    };
    registerWorkspaceStartRoutes(app, {
      readSettings: () => readSettingsFromDiskMigrated(),
      resolveWorkspaceDirectory,
      getController: getWorkspaceController,
      getAgentLibrary,
      stateDir: workspaceStateDir,
      promptSession: promptRoomSession,
      broadcastRoomEntry: (teamRunId, entry) => broadcastGlobalUiEvent({
        type: 'alcode:workspace.room.updated',
        properties: { teamRunId, entry },
      }),
      createAnchorSession: ({ directory, title }) => createWorkspaceAnchorSession({
        openCodeSessionClient: capabilityClient,
        workspaceDirectory: directory,
        title,
      }),
    });

    startRoomFormWatch({
      rootDir: workspaceStateDir,
      listForms: async () => {
        // The sweep runs on a timer with no request behind it, so there is no
        // request-scoped directory to resolve; the engine's form list is global.
        const client = await capabilityClient({});
        const listed = await client.form.list();
        return Array.isArray(listed) ? listed : [];
      },
      promptSession: promptRoomSession,
      broadcastRoomEntry: (teamRunId, entry) => broadcastGlobalUiEvent({
        type: 'alcode:workspace.room.updated',
        properties: { teamRunId, entry },
      }),
    });

    registerConfigEntityRoutes(app, {
      resolveProjectDirectory,
      resolveOptionalProjectDirectory,
      refreshOpenCodeAfterConfigChange,
      refreshManagedAgentsForChild,
      clientReloadDelayMs,
      getAgentSources,
      getAgentConfig,
      getAgentPermissions,
      listDisabledAgents,
      createAgent,
      updateAgent,
      deleteAgent,
      getCommandSources,
      getCommandConfig,
      createCommand,
      updateCommand,
      deleteCommand,
      listMcpConfigs,
      getMcpConfig,
      createMcpConfig,
      updateMcpConfig,
      deleteMcpConfig,
      listSnippets,
      getSnippet,
      createSnippet,
      updateSnippet,
      deleteSnippet,
      expandSnippets,
    });

    registerPluginRoutes(app, {
      resolveOptionalProjectDirectory,
      refreshOpenCodeAfterConfigChange,
      clientReloadDelayMs,
      listPluginEntries,
      getPluginEntry,
      createPluginEntry,
      updatePluginEntry,
      deletePluginEntry,
      listPluginDirFiles,
      readPluginDirFile,
      writePluginDirFile,
      deletePluginDirFile,
      encodePluginId,
      decodePluginId,
      getNpmInfo,
      parseNpmSpec,
      parsePathSpec,
      isExactSemver,
    });

    const { getProfiles, getProfile, getGlobalIdentity, resolveRepositoryGitPaths } = await import('../git/index.js');

    registerSkillRoutes(app, {
      fs,
      path,
      os,
      resolveProjectDirectory,
      resolveOptionalProjectDirectory,
      readSettingsFromDisk,
      sanitizeSkillCatalogs,
      isUnsafeSkillRelativePath,
      refreshOpenCodeAfterConfigChange,
      clientReloadDelayMs,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      getOpenCodePort,
      getSkillSources,
      discoverSkills,
      mergeDiscoveredSkills,
      createSkill,
      updateSkill,
      deleteSkill,
      renameSkill,
      isManagedSkillPath,
      readSkillSupportingFile,
      writeSkillSupportingFile,
      deleteSkillSupportingFile,
      SKILL_SCOPE,
      SKILL_DIR,
      getCuratedSkillsSources,
      getCacheKey,
      scanWithCache,
      parseSkillRepoSource,
      scanSkillsRepository,
      installSkillsFromRepository,
      fetchGitHubRepoMetas,
      getProfiles,
      getProfile,
      // Engine skills catalog (T7): loader-backed list + SKILL.md
      // install into managed roots. Additive: OpenCode-config discovery
      // and bridge/pane resolution are untouched.
      engineSkillCatalog: createEngineSkillCatalog({ userSkillDir: SKILL_DIR, writeSkillFile: writeMdFile }),
      omoSkillCatalog: createOmoSkillCatalog({ userSkillDir: SKILL_DIR, writeSkillFile: writeMdFile }),
    });

    registerQuotaRoutes(app, { getQuotaProviders });
    // Behind the /api session gate (registered in bootstrap) and before the
    // generic OpenCode proxy: the account panel's live TokenPanel quota read.
    // The store is the desktop-login singleton (capture and presentation
    // share one keychain); the subject resolver binds reads to the caller.
    createTokenpanelQuotaRuntime({
      userTokenStore: sharedUserTokenStore(),
      resolveSubject: (req) => uiAuthController?.resolveRequestAlcoreSub?.(req) ?? '',
      isAuthenticatedRequest: async (req) => {
        try {
          return (await uiAuthController?.resolveAuthContext?.(req)) !== null;
        } catch {
          return false;
        }
      },
    }).registerRoutes(app);
    // The account panel's live dynamic-plan read shares the quota path's
    // store (one keychain) and subject binding; see tokenpanel-plan.js.
    createTokenpanelPlanRuntime({
      userTokenStore: sharedUserTokenStore(),
      resolveSubject: (req) => uiAuthController?.resolveRequestAlcoreSub?.(req) ?? '',
      isAuthenticatedRequest: async (req) => {
        try {
          return (await uiAuthController?.resolveAuthContext?.(req)) !== null;
        } catch {
          return false;
        }
      },
    }).registerRoutes(app);
    // The account panel's per-metric entitlements read shares the quota
    // path's store (one keychain) and subject binding; see
    // tokenpanel-entitlements.js.
    createTokenpanelEntitlementsRuntime({
      userTokenStore: sharedUserTokenStore(),
      resolveSubject: (req) => uiAuthController?.resolveRequestAlcoreSub?.(req) ?? '',
      isAuthenticatedRequest: async (req) => {
        try {
          return (await uiAuthController?.resolveAuthContext?.(req)) !== null;
        } catch {
          return false;
        }
      },
    }).registerRoutes(app);
    registerSmallModelRoutes(app, { getSmallModelService });
    registerSessionGoalRoutes(app);
    const gitBinary = resolveGitBinaryForSpawn();
    const gitlabAuthStore = createSourceControlAuthStore({
      filePath: path.join(alcodeDataDir, 'source-control-auth.json'),
      // GitLab OAuth tokens live two hours; the store renews them before they lapse.
      refreshOAuthToken: async ({ origin, refreshToken }) => refreshGitLabAccessToken({
        origin, refreshToken, clientId: await resolveGitLabClientId(origin, readSettingsFromDisk),
      }),
    });
    // A GitHub account is either one Alcode stores or the gh CLI login
    // the user switched to; reads already accept both, so Git transport
    // (fork PR worktrees, clones) must too.
    const resolveSourceControlAccount = async ({ provider, instance, accountId, credentialRevision }) => {
      if (provider !== 'github') return gitlabAuthStore.readAccount(instance, accountId, credentialRevision);
      return await getGitHubAuthByAccountId(accountId, credentialRevision)
        ?? getGitHubCliCredential(accountId, credentialRevision);
    };
    const resolveTransportRepository = createPrivateRepositoryIdentityResolver({
      getTransportRevision: (directory) => readEffectiveGitTransportRevision(directory, { gitBinary }),
    });
    const contributorProvenance = createContributorProvenanceStore({
      filePath: path.join(alcodeDataDir, 'git-contributor-provenance.json'),
      resolveRepositoryIdentity: resolveTransportRepository,
      resolveGitPaths: resolveRepositoryGitPaths,
      fsImpl: fsPromises,
    });
    const sourceControlAuditStore = createSourceControlAuditStore({
      filePath: path.join(alcodeDataDir, 'source-control-audit.json'),
      fsImpl: fsPromises,
    });
    const sshCredentialStore = createManagedSshCredentialStore({
      filePath: path.join(alcodeDataDir, 'git-ssh-credentials.json'),
      fsImpl: fsPromises,
    });
    const managedSshInventory = createManagedSshInventory({
      store: sshCredentialStore,
      snapshotRoot: path.join(alcodeDataDir, 'git-ssh-operation-keys'),
      discoveryRoot: path.join(os.homedir(), '.ssh'),
      managedKeyRoot: path.join(alcodeDataDir, 'git-ssh-private-keys'),
      fsImpl: fsPromises,
    });
    // What a repository's own `.git/config` names for pushing and pulling
    // follows its grants: Alcode's credential helper for an account, the
    // SSH wrapper with the key for a managed key, nothing for System Git.
    const syncRepositoryTransport = async (directory, read) => {
      if (typeof directory !== 'string' || !directory.trim() || !gitRepositoryCredentialRuntime) return;
      const grants = (read?.binding?.remotes ?? []).filter((grant) => grant.readiness === 'ready' && grant.mode === 'managed' && grant.credentialId);
      let credentialHelper = null;
      let sshCommand = null;
      for (const grant of grants) {
        let reference;
        try { reference = parseGitCredentialReference(grant.credentialId); } catch { continue; }
        if (reference.transport === 'https') credentialHelper = gitRepositoryCredentialRuntime.helperCommand();
        if (reference.transport === 'ssh' && !sshCommand) {
          const key = await sshCredentialStore.lookup(reference.keyId);
          if (key?.privateKeyPath) sshCommand = managedSshCommand(key.privateKeyPath);
        }
      }
      await configureRepositoryTransport(directory, { credentialHelper, sshCommand });
    };
    // Shared short-lived answers for provider reads; registered before the
    // GitHub, GitLab and Linear routes it fronts.
    const providerReadCache = createProviderReadCache();
    app.use(providerReadCache.middleware);
    walkthroughBindingService = registerSourceControlRoutes(app, {
      onRepositoryTransportChanged: syncRepositoryTransport,
      validateManagedSshCredential: managedSshInventory.assertAvailable,
      readManagedSshCredentialPresentation: managedSshInventory.presentation,
      configRoot: alcodeDataDir,
      resolveTransportRepository,
      auditStore: sourceControlAuditStore,
      runtimeIdentity: gitRuntimeIdentity,
      readTransportAccount: resolveSourceControlAccount,
      resolveCheckoutAuxiliary: async ({ directory, parentEndpoint, parentRemoteName, kind, path: checkoutPath }) => {
        if (!(networkOperations?.inspectCheckoutHydration instanceof Function)) return null;
        const inspection = await networkOperations.inspectCheckoutHydration({
          directory, parentEndpoint, parentRemoteName,
        });
        return inspection.requirements.find((entry) => entry.kind === kind && entry.path === checkoutPath) ?? null;
      },
      github: {
        // A worktree made from a fork PR has no upstream; its provenance says
        // which remote the branch came from, so PR status can find the PR.
        readContributorProvenance: contributorProvenance.read,
      },
      gitlab: {
        configRoot: alcodeDataDir,
        store: gitlabAuthStore,
        readSettings: readSettingsFromDisk,
      },
    });
    registerWalkthroughRoutes(app, {
      getWalkthroughService,
      validateReadContext: walkthroughBindingService.validateReadContext,
    });
    // Live state of the linked pull requests, merge requests and issues the
    // clients show, refreshed here and pushed over the event stream.
    const findEventClient = (connectionId) => {
      for (const client of getAlcodeEventClients()) {
        if (client.alcodeConnectionId === connectionId) return client;
      }
      return null;
    };
    const trackedItemsService = createTrackedItemsService({
      readers: createTrackedItemReaders({ readGitLabLiveSummaries: walkthroughBindingService.readGitLabLiveSummaries }),
      persistence: createTrackedItemsPersistence({ dataDir: alcodeDataDir }),
      isConnectionOpen: (connectionId) => findEventClient(connectionId) !== null,
      send: (connectionId, event) => {
        const client = findEventClient(connectionId);
        if (!client) return false;
        try {
          writeSseEvent(client, event);
          return true;
        } catch {
          getAlcodeEventClients().delete(client);
          return false;
        }
      },
    });
    // A finished agent turn may have pushed a branch or opened a pull request.
    // Followed items refresh on the server; clients are told which directory
    // to look at again for branches that had no pull request. Bursts of idle
    // events around a turn boundary are coalesced per directory.
    const TURN_SETTLE_MS = 3000;
    const settlingDirectories = new Map();
    const announceTurnFinished = (directory) => {
      if (settlingDirectories.has(directory)) return;
      settlingDirectories.set(directory, setTimeout(() => {
        settlingDirectories.delete(directory);
        const clients = getAlcodeEventClients();
        for (const client of clients) {
          try {
            writeSseEvent(client, { type: 'alcode:source-control.activity', properties: { directory } });
          } catch {
            clients.delete(client);
          }
        }
      }, TURN_SETTLE_MS));
    };
    // The hub translates v2 wire events into the server's vocabulary once.
    globalEventHub?.subscribeEvent((event) => {
      for (const payload of event?.translated?.() ?? []) {
        if (payload?.type === 'session.idle' || (payload?.type === 'session.status' && payload.properties?.status?.type === 'idle')) {
          trackedItemsService.noteTurnFinished();
          providerReadCache.clear();
          if (event.directory && event.directory !== 'global') announceTurnFinished(event.directory);
          return;
        }
      }
    });
    registerTrackedItemsRoutes(app, { service: trackedItemsService });
    const resolveGitIdentity = async (identityId) => {
      if (identityId === 'global') {
        const identity = await getGlobalIdentity();
        return identity?.userName && identity?.userEmail ? { userName: identity.userName, userEmail: identity.userEmail } : null;
      }
      const identity = getProfile(identityId);
      return identity?.userName && identity?.userEmail ? identity : null;
    };
    const validateGitIdentity = async (identityId) => {
      const profile = await resolveGitIdentity(identityId);
      if (!profile) throw new Error('Git identity profile is unavailable');
      return profile;
    };
    const networkOperationStore = createGitNetworkOperationStore({
      filePath: path.join(alcodeDataDir, 'git-network-operations.json'),
      fsImpl: fsPromises,
    });
    const gitCredentialResolver = createGitCredentialResolver({
      readGitHubAccount: (accountId, credentialRevision) => resolveSourceControlAccount({
        provider: 'github', instance: 'github.com', accountId, credentialRevision,
      }),
      readGitLabAccount: (instance, accountId, credentialRevision) => resolveSourceControlAccount({
        provider: 'gitlab', instance, accountId, credentialRevision,
      }),
      lookupManagedSshKey: sshCredentialStore.lookup,
      fsImpl: fsPromises,
      snapshotRoot: path.join(alcodeDataDir, 'git-ssh-operation-keys'),
    });
    registerSkillRoutes(app, {
      fs,
      path,
      os,
      resolveProjectDirectory,
      resolveOptionalProjectDirectory,
      readSettingsFromDisk,
      sanitizeSkillCatalogs,
      isUnsafeSkillRelativePath,
      refreshOpenCodeAfterConfigChange,
      clientReloadDelayMs,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      getOpenCodePort,
      getSkillSources,
      discoverSkills,
      mergeDiscoveredSkills,
      createSkill,
      updateSkill,
      deleteSkill,
      renameSkill,
      isManagedSkillPath,
      readSkillSupportingFile,
      writeSkillSupportingFile,
      deleteSkillSupportingFile,
      SKILL_SCOPE,
      SKILL_DIR,
      getCuratedSkillsSources,
      getCacheKey,
      scanWithCache,
      parseSkillRepoSource,
      scanSkillsRepository,
      installSkillsFromRepository,
      fetchGitHubRepoMetas,
      getProfiles,
      getProfile,
      createHttpsCredentialReference,
      resolveSourceControlAccount,
      credentialResolver: gitCredentialResolver,
    });
    gitRepositoryCredentialRuntime = createGitRepositoryCredentialRuntime({
      readBinding: (directory) => walkthroughBindingService.get(directory),
      credentialResolver: gitCredentialResolver,
      dataDir: alcodeDataDir,
      fsPromises,
      getActivePort: routeDependencies.getActivePort ?? (() => null),
      getActiveHost: routeDependencies.getActiveHost ?? (() => null),
    });
    gitRepositoryCredentialRuntime.registerRoutes(app);
    networkOperations = createNetworkOperations({
      validateManagedSshCredential: managedSshInventory.assertAvailable,
      resolveSourceControlAccount,
      bindClonedRepository: walkthroughBindingService.bindClonedRepository,
      validateGitTransportContext: walkthroughBindingService.validateGitTransportContext,
      validateGitAuxiliaryContext: walkthroughBindingService.validateGitAuxiliaryContext,
      contributorProvenance,
      resolveChangeRequestSource: walkthroughBindingService.resolveChangeRequestSource,
      credentialResolver: gitCredentialResolver,
      runtimeIdentity: gitRuntimeIdentity,
      auditStore: sourceControlAuditStore,
      operationStore: networkOperationStore,
      onCheckoutHydrated: (directory) => completeWorktreeCheckoutHydration(directory, {
        bootstrapStore: worktreeBootstrapStore,
      }),
      spawnImpl: spawn,
      fsImpl: fsPromises,
      pathImpl: path,
      gitBinary,
      validateGitIdentity,
      resolveGitIdentity,
      trustedDirectoriesConfig: createTrustedDirectoriesConfig({ gitBinary }),
    });
    await registerBuiltInGuests({ persistPath: extensionsPersistPath(alcodeDataDir), root: routeDependencies.builtInExtensionsDir });
    registerGuestRoutes(app, { alcodeDataDir, alcodeVersion, resolveGitBinaryForSpawn, resolveOptionalProjectDirectory, getSmallModelService, onGuestDeactivated, surfaceViewerHeaders });
    gitWorktreeCreation = registerGitRoutes(app, {
      // Identities for accounts connected before identities carried one are
      // made the first time identities are listed: a moment someone asked for,
      // not startup, where a development restart can kill a process holding a
      // provider store's lock.
      backfillIdentities: walkthroughBindingService.backfillConnectedIdentities,
      managedSshInventory,
      networkOperations,
      contributorProvenance,
      resolveChangeRequestSource: walkthroughBindingService.resolveChangeRequestSource,
      createHttpsCredentialReference,
      getSourceControlBinding: walkthroughBindingService.get,
      resolveSourceControlAccount,
      errorRedactionSecrets: [alcodeDataDir],
      worktreeBootstrapStore,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      emitWorktreeChanged: ({ directories, at }) => {
        const clients = getAlcodeEventClients();
        for (const client of clients) {
          try {
            writeSseEvent(client, {
              type: 'alcode:worktree-changed',
              properties: { directories, at },
            });
          } catch {
            clients.delete(client);
          }
        }
      },
    });
    registerLinearRoutes(app);
    registerDevServerRoutes(app, { scanner: devServerScanner, getOwnPorts });
    registerMagicPromptRoutes(app, {
      fsPromises,
      path,
      alcodeDataDir,
    });
    registerProjectContextRoutes(app, { projectContextRuntime });
    registerProjectDirectoryRoutes(app, {
      fsPromises,
      validateDirectoryPath,
      readSettingsFromDisk,
      sanitizeProjects,
      persistSettings,
    });
    registerProjectSetupRoutes(app, { projectConfigRuntime });
    registerAgentMemoryRoutes(app, { agentMemoryRuntime, isAgentMemoryEnabled });
    registerCodeGraphRoutes(app, { codeGraphRuntime });
    registerRunGraphRoutes(app);
    registerSessionKnowledgeRoutes(app, { sessionKnowledgeRuntime });
    registerMessageSearchRoutes(app, { messageSearchRuntime });
    registerSessionWarmingRoutes(app, {
      sessionWarmingRuntime,
      setGlobalWarming: setWarmingEnabled,
      setGlobalWarmingDuration: setWarmingDuration,
    });

    registerSessionFoldersRoutes(app, {
      fsPromises,
      path,
      alcodeDataDir,
      // Folders are shared by every client of this server; each one reads
      // them again when told they changed.
      onChanged: (updatedAt) => {
        const clients = getAlcodeEventClients();
        for (const client of clients) {
          try {
            writeSseEvent(client, { type: 'openchamber:session-folders-changed', properties: { updatedAt } });
          } catch {
            clients.delete(client);
          }
        }
      },
    });
    // Content search looks for ripgrep on the same PATH user commands get, so
    // a desktop app launched from the Dock still finds a Homebrew install.
    const { resolveRipgrepBinary } = createRipgrepResolver({ fs, path, buildSearchPath: buildAugmentedPath });
    registerFsRoutes(app, {
      os,
      path,
      fsPromises,
      spawn,
      crypto,
      normalizeDirectoryPath,
      resolveProjectDirectory,
      buildAugmentedPath,
      resolveGitBinaryForSpawn,
      resolveRipgrepBinary,
      alcodeUserConfigRoot,
      cloneRepository: networkOperations.cloneRepository,
      managedChatsRoot,
      environmentRuntime,
    });
    registerEnvironmentRoutes(app, { store: environmentStore, runtime: environmentRuntime, listProjects: listConfiguredProjects });
  };

  return {
    registerRoutes,
    hydrateBoundCheckout,
    createChangeRequestWorktree,
    /** Writes the Git credential helper's endpoint file; a no-op until the Git routes are registered. */
    publishRepositoryCredentialEndpoint: async () => { await gitRepositoryCredentialRuntime?.publish(); },
  };
};
