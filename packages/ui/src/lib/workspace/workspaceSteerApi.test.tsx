import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { Session } from '@/lib/opencode/model';
import { steerWorkspaceLead, steerWorkspaceSession } from './workspaceSteerApi';

describe('steerWorkspaceSession', () => {
  let dom: Window;

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage });
  });

  afterEach(async () => {
    await dom.happyDOM.close();
  });

  const sessionWith = (model: { providerID: string; modelID: string } | null): Session =>
    ({ id: 'ses_lead', directory: 'C:/p', metadata: {}, model }) as unknown as Session;

  test('sends the steer to the participant session with its provider', async () => {
    const { opencodeClient } = await import('@/lib/opencode/client');
    const getSessionSpy = spyOn(opencodeClient, 'getSession').mockImplementation(
      async () => sessionWith({ providerID: 'alcore', modelID: 'al-1-4' }) as never,
    );
    const sendSpy = spyOn(opencodeClient, 'sendMessage').mockImplementation(async () => 'msg_1');
    try {
      await steerWorkspaceSession({ sessionId: 'ses_lead', directory: 'C:/p', text: '  hi team  ' });
      expect(sendSpy.mock.calls.length).toBe(1);
      const call = sendSpy.mock.calls[0][0];
      expect(call.id).toBe('ses_lead');
      expect(call.text).toBe('hi team');
      expect(call.providerID).toBe('alcore');
      expect(call.directory).toBe('C:/p');
      expect(getSessionSpy.mock.calls[0]).toEqual(['ses_lead', 'C:/p']);
    } finally {
      getSessionSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('rejects empty text and missing model bindings', async () => {
    const { opencodeClient } = await import('@/lib/opencode/client');
    const sendSpy = spyOn(opencodeClient, 'sendMessage').mockImplementation(async () => 'msg_1');
    const getSessionSpy = spyOn(opencodeClient, 'getSession').mockImplementation(
      async () => sessionWith(null) as never,
    );
    try {
      const empty = (await steerWorkspaceSession({ sessionId: 's', directory: 'd', text: '   ' }).catch((error: unknown) => error)) as { status: number };
      expect(empty.status).toBe(422);
      const noModel = (await steerWorkspaceSession({ sessionId: 's', directory: 'd', text: 'hi' }).catch((error: unknown) => error)) as { status: number };
      expect(noModel.status).toBe(409);
      expect(sendSpy.mock.calls.length).toBe(0);
    } finally {
      sendSpy.mockRestore();
      getSessionSpy.mockRestore();
    }
  });

  test('the lead form routes through the session steerer', async () => {
    const { opencodeClient } = await import('@/lib/opencode/client');
    const getSessionSpy = spyOn(opencodeClient, 'getSession').mockImplementation(
      async () => sessionWith({ providerID: 'p', modelID: 'm' }) as never,
    );
    const sendSpy = spyOn(opencodeClient, 'sendMessage').mockImplementation(async () => 'msg_1');
    try {
      await steerWorkspaceLead({ leadSessionId: 'ses_lead', directory: 'd', text: 'go' });
      expect(sendSpy.mock.calls.length).toBe(1);
      expect(sendSpy.mock.calls[0][0].id).toBe('ses_lead');
    } finally {
      getSessionSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });
});
