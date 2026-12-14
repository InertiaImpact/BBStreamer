import * as GCodePreview from '../../vendor/gcode-preview.esm.js';
import * as THREE from '../../vendor/three.module.js';
import { outlinedModel } from './outline.js';

const canvas = document.getElementById('model');
const status = document.getElementById('status');
let preview, currentJob = '', loading = false, radius = 100, center = new THREE.Vector3();
let lastDraw = 0;

function palette(text, print) {
  const line = text.match(/^;\s*filament_colou?r\s*=\s*(.+)$/mi)?.[1];
  const sliced = line?.split(';').map(value => value.trim()).filter(value => /^#[0-9a-f]{6}$/i.test(value));
  if (sliced?.length) return sliced;
  const trays = print?.ams?.ams?.flatMap(unit => unit.tray || []) || [];
  return trays.length ? trays.map(tray => /^[0-9a-f]{6}/i.test(tray.tray_color || '') ? `#${tray.tray_color.slice(0, 6)}` : '#aaaaaa') : ['#aaaaaa'];
}

async function load(print, key) {
  loading = true;
  status.textContent = 'Loading print model…';
  try {
    const response = await fetch('/api/gcode/current', { cache: 'no-store', signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error('Waiting for the sliced print file…');
    const text = await response.text();
    if (text.length > 128 * 1024 * 1024) throw new Error('Print file is too large to preview.');
    preview.clear();
    preview.extrusionColor = palette(text, print);
    let offset = 0, count = 0;
    while (offset < text.length) {
      const lines = [];
      for (let i = 0; i < 5000 && offset < text.length; i++) {
        let end = text.indexOf('\n', offset);
        if (end < 0) end = text.length;
        lines.push(text.slice(offset, end)); offset = end + 1;
      }
      count += lines.length;
      if (count > 2000000) throw new Error('Print exceeds the model preview limit.');
      preview.parser.parseGCode(lines);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (!preview.layers?.length) throw new Error('No printable model found in the sliced file.');
    preview.endLayer = preview.layers.length;
    preview.render();
    for (const child of [...preview.scene.children]) if (child.type === 'LineSegments') preview.scene.remove(child);
    const bounds = new THREE.Box3().setFromObject(preview.group);
    if (bounds.isEmpty()) throw new Error('No printable model found in the sliced file.');
    bounds.getCenter(center);
    const size = bounds.getSize(new THREE.Vector3());
    const halfFov = THREE.MathUtils.degToRad(preview.camera.fov / 2);
    radius = Math.max(35, size.length() * 0.6 / Math.sin(halfFov));
    currentJob = key;
    status.textContent = '';
  } catch (error) {
    currentJob = '';
    status.textContent = error.message || 'Could not load the print model.';
  } finally { loading = false; }
}

async function poll() {
  try {
    const data = await (await fetch('/data.json', { cache: 'no-store', signal: AbortSignal.timeout(5000) })).json();
    const print = data.print || {};
    const key = [print._bb_job_id, print.subtask_id, print.task_id, print.gcode_file].filter(Boolean).join(':');
    if (!key || ['IDLE', 'FAILED'].includes(print.gcode_state)) {
      if (!loading) status.textContent = 'Waiting for a print…';
    } else if (key !== currentJob && !loading) void load(print, key);
  } catch { if (!currentJob) status.textContent = 'Waiting for printer connection…'; }
  setTimeout(poll, 5000);
}

try {
  preview = GCodePreview.init({ canvas, extrusionColor: '#aaaaaa', renderTravel: false,
    buildVolume: { x: 350, y: 320, z: 325 }, initialCameraPosition: [-120, 130, 150] });
  preview.cancelAnimation();
  preview.scene.background = null;
  preview.scene.fog = null;
  preview.renderer.setClearColor(0x000000, 0);
  const drawModel = outlinedModel(preview.renderer);
  function animate(time) {
    requestAnimationFrame(animate);
    if (!currentJob || document.hidden || time - lastDraw < (window.bbStreamOverlay ? 250 : 66)) return;
    lastDraw = time;
    const angle = time * 0.00018;
    preview.camera.position.set(center.x + Math.sin(angle) * radius, center.y + radius * 0.55, center.z + Math.cos(angle) * radius);
    preview.camera.lookAt(center);
    drawModel(preview.scene, preview.camera, radius);
  }
  requestAnimationFrame(animate);
  void poll();
} catch { status.textContent = '3D preview requires WebGL.'; }
