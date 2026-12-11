import { opencodeClient } from '@/lib/opencode/client';
import { AgentWorkspaceRequestError } from '@/lib/agent-workspace/agentWorkspaceStart';

/**
 * Steer one participant of a workspace run: a typed message appended to that
 * session's turn, through the same send path the chat uses (provider guards
 * included). The lead is the default recipient; a member steered directly
 * receives it in its own turn and answers in its own session history, which
 * the room view renders beside everyone else's.
 */
export type WorkspaceSessionSteerer = (input: { sessionId: string; directory: string; text: string }) => Promise<void>;

export const steerWorkspaceSession = async (input: {
  sessionId: string;
  directory: string;
  text: string;
}): Promise<void> => {
  const text = input.text.trim();
  if (text.length === 0) {
    throw new AgentWorkspaceRequestError('Steering text is required', 422, 'workspace_steer_text_required');
  }
  const session = await opencodeClient.getSession(input.sessionId, input.directory);
  const providerID = session.model?.providerID ?? '';
  if (providerID === '') {
    throw new AgentWorkspaceRequestError('That participant has no model bound to steer', 409, 'workspace_steer_no_model');
  }
  // `sendMessage`'s `id` is the target SESSION id; the message id is minted
  // inside it, so the steer lands on the participant's own session.
  await opencodeClient.sendMessage({
    id: input.sessionId,
    text,
    providerID,
    directory: input.directory,
  });
};

/**
 * The lead-addressed form of `steerWorkspaceSession`.
 */
export const steerWorkspaceLead = async (input: {
  leadSessionId: string;
  directory: string;
  text: string;
}): Promise<void> => {
  await steerWorkspaceSession({ sessionId: input.leadSessionId, directory: input.directory, text: input.text });
};
