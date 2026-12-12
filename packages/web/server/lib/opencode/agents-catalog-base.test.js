import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The path constants are frozen when the modules load, so point
// XDG_CONFIG_HOME at an empty scratch directory BEFORE importing them.
// Nothing in this file may touch the real ~/.config/opencode: the user
// layer must be empty so every static entry resolves from the catalog.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-catalog-base-'));
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { getAgentConfig } = await import('./agents.js');
const { OMO_NATIVE_AGENT_CONFIG } = await import('../agents/omo-native-catalog.bundle.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.XDG_CONFIG_HOME;
});

describe('native agent editor base', () => {
  it('seeds every static entry from the catalog so the v2 form loads real values', () => {
    for (const name of Object.keys(OMO_NATIVE_AGENT_CONFIG)) {
      const found = getAgentConfig(name, root);
      expect(found.source).toBe('catalog');
      expect(typeof found.config.description).toBe('string');
      // No frozen model: the static map no longer pins the head of the
      // fallback chain, so the hermetic seed carries no model and the
      // runtime resolves one from the connected providers at build time.
      expect(found.config.model).toBeUndefined();
      // plan ships description-only by design (no prompt); the rest seed a body.
      if (name === 'plan') expect(found.config.system).toBeUndefined();
      else expect(typeof found.config.system).toBe('string');
    }
  });

  it('seeds no per-agent tool or permission restriction', () => {
    for (const name of Object.keys(OMO_NATIVE_AGENT_CONFIG)) {
      const entry = getAgentConfig(name, root);
      expect(entry.source).toBe('catalog');
      // One shared Workspace environment: role/name never narrows tools.
      expect(entry.config.permissions ?? []).toEqual([]);
    }
  });

  it('leaves unknown and category names unseeded', () => {
    expect(getAgentConfig('no-such-agent', root).source).toBe('none');
    expect(getAgentConfig('ultrabrain', root).source).toBe('none');
  });
});
