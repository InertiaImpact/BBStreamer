import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Register the extra theme in BBStreamer's managed copy of BambuBoard.
// Keep stock theme rules intact, including when the runtime is upgraded.
export async function installOverlayTheme(board) {
  const editor = join(board, 'views', 'scene-editor.html');
  const customizer = join(board, 'public', 'widgets', '_customizer.js');
  const html = await readFile(editor, 'utf8');
  const script = await readFile(customizer, 'utf8');
  const option = '<option value="transparent">transparent</option>';
  if (!html.includes(option)) throw new Error('Widget theme selector unavailable.');
  if (!script.includes('/widgets/semi-transparent.css')) {
    const loader = `
if (new URLSearchParams(location.search).get('theme') === 'semi-transparent') {
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/widgets/semi-transparent.css';
  document.head.appendChild(style);
}
`;
    await writeFile(customizer, script + loader);
  }
  if (!html.includes('value="semi-transparent"')) {
    const extra = '<option value="semi-transparent">Semi-transparent</option>';
    await writeFile(editor, html.replace(option, option + '\n          ' + extra));
  }
}
