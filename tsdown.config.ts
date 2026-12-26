import type { UserConfig } from 'tsdown'

const packageId = '@eddyskywalker/dsh-chatgpt-subscription'
const clientExternals = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-runtime/client',
]

const host: UserConfig = {
  name: packageId,
  entry: {
    index: 'src/index.ts',
    launcher: 'src/launcher.ts',
    'launcher-progress-updates': 'src/launcher-progress-updates.ts',
    'progress-updates': 'src/entries/progress-updates.ts',
    'plan-mode-pipeline': 'src/entries/plan-mode-pipeline.ts',
    'plan-mode': 'src/entries/plan-mode.ts',
    'tool-result-pruner': 'src/entries/tool-result-pruner.ts',
    codemode: 'src/entries/codemode.ts',
    'aws-quick-mcp': 'src/entries/aws-quick-mcp.ts',
    'reverse-board': 'src/entries/reverse-board.ts',
    'swarm-board': 'src/entries/swarm-board.ts',
    'prompt-injection-extension': 'src/entries/prompt-injection-extension.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  fixedExtension: false,
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-host-webserver',
      '@deepseek-ai/dsh-attachment',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-session-store',
      // Code Mode delegates sub-calls to the kernel's executor, so bundling a second
      // copy would apply another policy pipeline; these imports must resolve from the host.
      '@deepseek-ai/dsh-tool-executor-native',
      '@deepseek-ai/dsh-tool-registry-native',
      '@deepseek-ai/dsh-tools/pipeline',
      // ptc-runtime-node checks instanceof, so Code Mode must resolve the host's
      // module rather than bundle a second class identity.
      '@deepseek-ai/dsh-ptc-runtime',
    ],
  },
}

const client: UserConfig = {
  name: `${packageId}/client`,
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: clientExternals,
    alwaysBundle: (id: string) => clientExternals.includes(id) ? undefined : true,
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(packageId)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default [host, client]
