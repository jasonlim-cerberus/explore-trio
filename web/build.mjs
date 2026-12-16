import { cp, mkdir } from 'node:fs/promises';

await cp('public', 'dist', { recursive: true });
await cp('public/scores.html', 'dist/index.html');
await mkdir('dist/vendor', { recursive: true });
for (const [source, dest] of [
  ['html2canvas/dist/html2canvas.min.js', 'html2canvas.min.js'],
  ['markdown-it/dist/markdown-it.min.js', 'markdown-it.min.js'],
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'fit.js'],
]) {
  await cp('node_modules/' + source, 'dist/vendor/' + dest);
}
