import { describe, expect, it } from 'vitest';
import { createAlcodeControlService } from './service.js';

const createService = (overrides = {}) => {
  const calls = { list: 0, reply: [] };
  const client = {
    form: {
      list: async () => {
        calls.list += 1;
        return [
          { id: 'form-lead', sessionID: 'ses_lead' },
          { id: 'form-child', sessionID: 'ses_child' },
        ];
      },
    },
    session: { form: { reply: async (input) => { calls.reply.push(input); } } },
  };
  return {
    calls,
    service: createAlcodeControlService({
      readSettingsFromDiskMigrated: async () => ({}),
      sanitizeProjects: (value) => value,
      buildOpenCodeUrl: () => 'http://localhost',
      getOpenCodeAuthHeaders: () => ({}),
      waitForOpenCodeReady: async () => {},
      sessionService: {},
      scheduledTaskService: {},
      createClient: async () => client,
      ...overrides,
    }),
  };
};

describe('subagent questions', () => {
  it('lists every waiting form, and one session when asked', async () => {
    const { service, calls } = createService();
    const all = await service.execute('form.list', {}, '/repo', 1000);
    expect(all.forms).toHaveLength(2);
    expect(calls.list).toBe(1);
    const one = await service.execute('form.list', { sessionId: 'ses_child' }, '/repo', 1000);
    expect(one.forms).toEqual([{ id: 'form-child', sessionID: 'ses_child' }]);
  });

  it('answers the subagent form instead of handing it to the owner', async () => {
    const { service, calls } = createService();
    const result = await service.execute(
      'session.form.reply',
      { sessionId: 'ses_child', formId: 'form-child', answer: { choice: 'rederive' } },
      '/repo',
      1000,
    );
    expect(result).toEqual({ sessionId: 'ses_child', formId: 'form-child', replied: true });
    expect(calls.reply).toEqual([{ sessionID: 'ses_child', formID: 'form-child', answer: { choice: 'rederive' } }]);
  });

  it('refuses an incomplete answer', async () => {
    const { service } = createService();
    await expect(service.execute('session.form.reply', { sessionId: 'ses_child' }, '/repo', 1000)).rejects.toThrow('formId');
  });
});
