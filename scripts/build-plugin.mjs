#!/usr/bin/env node
// Finishes the self-contained Claude Code plugin in `dist-plugin/eververb`.
// `tsup` (tsup.config.ts) has written the plugin's own files there; this copies
// the built CLI beside them and prints the facts a plugin directory's
// checklist asks for. Run by `pnpm build`, after `tsup`.
//
//   dist-plugin/eververb/dist/**   every built file but the source maps and
//                                  `dist/hosts` (the two install-script plugins)
//
// Usage: node scripts/build-plugin.mjs [--check]
//   --check  exit 1 when a hook, server or launcher command leaves the plugin
//            folder (`..`) or carries a program on its command line.
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const built = join(repo, 'dist');
const out = join(repo, 'dist-plugin', 'eververb');

if (!existsSync(join(built, 'index.js')) || !existsSync(join(built, 'wallet-kdf-worker.mjs'))) {
  console.error('build-plugin: dist/ is not built. Run `pnpm build`.');
  process.exit(1);
}
if (!existsSync(join(out, '.claude-plugin', 'plugin.json'))) {
  console.error('build-plugin: dist-plugin/eververb has no manifest. Run `pnpm build`.');
  process.exit(1);
}

cpSync(built, join(out, 'dist'), {
  recursive: true,
  filter: (source) => !source.endsWith('.map') && relative(built, source).split(sep)[0] !== 'hosts',
});

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) walk(path);
    else files.push({ path: relative(out, path).split(sep).join('/'), size: info.size });
  }
})(out);

const KIB = 1024;
const total = files.reduce((sum, file) => sum + file.size, 0);
const big = files.filter((file) => file.size > 256 * KIB).sort((a, b) => b.size - a.size);
console.log(`plugin: ${relative(repo, out)}`);
console.log(`files: ${files.length}, ${(total / KIB / KIB).toFixed(2)} MiB (${total} bytes)`);
console.log(`files over 256 KiB: ${big.length}`);
for (const file of big)
  console.log(`  ${(file.size / KIB).toFixed(0).padStart(6)} KiB  ${file.path}`);

// The commands Claude Code runs: every one written in full from the plugin's
// root, none reaching above it, none with a program on its command line.
const launches = [];
const mcp = JSON.parse(readFileSync(join(out, '.mcp.json'), 'utf8'));
for (const [name, server] of Object.entries(mcp.mcpServers)) {
  launches.push({ where: `.mcp.json ${name}`, ...server });
}
const hooks = JSON.parse(readFileSync(join(out, 'hooks', 'hooks.json'), 'utf8'));
for (const [event, entries] of Object.entries(hooks.hooks)) {
  for (const entry of entries) {
    for (const hook of entry.hooks) {
      if (hook.type === 'command') launches.push({ where: `hooks.json ${event}`, ...hook });
    }
  }
}
const problems = [];
for (const { where, command, args = [] } of launches) {
  const words = [command, ...args];
  if (words.some((word) => word.split('/').includes('..'))) problems.push(`${where}: uses ".."`);
  if (args.some((word) => /^(-e|--eval|-p|--print|-c)$/.test(word))) {
    problems.push(`${where}: carries a program on its command line`);
  }
  const paths = args.filter((word) => word.includes('/'));
  if (paths.some((word) => !word.startsWith('${CLAUDE_PLUGIN_ROOT}/'))) {
    problems.push(`${where}: a path is not written from \${CLAUDE_PLUGIN_ROOT}`);
  }
  for (const word of paths) {
    const file = join(out, word.replace('${CLAUDE_PLUGIN_ROOT}/', ''));
    if (!existsSync(file)) problems.push(`${where}: ${word} is not in the plugin`);
  }
}
const launcher = readFileSync(join(out, 'bin', 'eververb'), 'utf8');
if (launcher.includes('..')) problems.push('bin/eververb: uses ".."');
if ((statSync(join(out, 'bin', 'eververb')).mode & 0o111) === 0) {
  problems.push('bin/eververb: is not executable');
}
console.log(`commands: ${launches.length}, problems: ${problems.length}`);
for (const problem of problems) console.log(`  ${problem}`);
if (problems.length > 0 && process.argv.includes('--check')) process.exit(1);
