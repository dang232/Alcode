import { opencodeClient } from '@/lib/opencode/client';
import { AgentWorkspaceRequestError } from '@/lib/agent-workspace/agentWorkspaceStart';

/**
 * Steer the run's Team Lead: one user-typed instruction appended to the lead
 * session's turn, through the same send path the chat uses (provider guards
 * included). The lead is the only promptable actor in a run — members are
 * subagent sessions and stay closed to prompting — and the message lands in
 * the lead session history, so the chat tab shows what was steered and when.
 */
export const steerWorkspaceLead = async (input: {
  leadSessionId: string;
  directory: string;
  text: string;
}): Promise<void> => {
  const text = input.text.trim();
  if (text.length === 0) {
    throw new AgentWorkspaceRequestError('Steering text is required', 422, 'workspace_steer_text_required');
  }
  const session = await opencodeClient.getSession(input.leadSessionId, input.directory);
  const providerID = session.model?.providerID ?? '';
  if (providerID === '') {
    throw new AgentWorkspaceRequestError('The lead has no model bound to steer', 409, 'workspace_steer_no_model');
  }
  await opencodeClient.sendMessage({
    id: crypto.randomUUID(),
    text,
    providerID,
    directory: input.directory,
  });
};
