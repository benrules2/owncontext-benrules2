import { build } from 'esbuild';
import { Buffer } from 'node:buffer';
import { error } from 'node:console';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

export async function run(name) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  try {
    // Bundles the real Worker, replacing only the Workers runtime module that Node does not have.
    const result = await build({ entryPoints: [join(root, `src/cli/${name}.ts`)], write: false, bundle: true, platform: 'node',
      format: 'esm', logLevel: 'silent', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/');" },
      plugins: [{ name: 'workers-runtime', setup(setup) {
        setup.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({ path, namespace: 'workers-runtime' }));
        setup.onLoad({ filter: /.*/, namespace: 'workers-runtime' }, () => ({
          contents: 'export class WorkerEntrypoint {}; export class DurableObject {}; export class RpcTarget {}; export const env = {}; export const exports = {};' }));
      } }] });
    const { main } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    await main(root);
  } catch (cause) {
    error(cause instanceof Error ? cause.message : 'The server could not start.');
    process.exitCode = 1;
  }
}
