import { cp, mkdir } from 'node:fs/promises';

await cp('public', 'dist', { recursive: true });
await mkdir('dist/vendor', { recursive: true });
for (const [source, dest] of [
  ['markdown-it/dist/markdown-it.min.js', 'markdown-it.min.js'],
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'fit.js'],
]) {
  await cp('node_modules/' + source, 'dist/vendor/' + dest);
}
