/**
 * Packaged Electron loads the vendored engine sources directly from
 * `@alcode/omo-engine`. Those sources are TypeScript and use extensionless
 * relative imports, which Node's ESM loader does not resolve on its own.
 * Transform them with Node's built-in type stripper and retry extensionless
 * specifiers as `.ts`, `.tsx`, `.js`, `.mjs`, or a directory index.
 */
import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';

const RESOLVE_SUFFIXES = ['.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'];

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const isFileSpecifier = specifier.startsWith('.') || specifier.startsWith('file:');
    const retryable = error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'ERR_UNSUPPORTED_DIR_IMPORT';
    if (!isFileSpecifier || !retryable) throw error;
    for (const suffix of RESOLVE_SUFFIXES) {
      try {
        return await nextResolve(specifier + suffix, context);
      } catch {
        // Try the next suffix.
      }
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('.ts') || url.endsWith('.tsx')) {
    const source = await readFile(new URL(url), 'utf8');
    return {
      format: 'module',
      source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url }),
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
