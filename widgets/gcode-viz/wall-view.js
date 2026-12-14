import * as THREE from '../../vendor/three.module.js';
import { outlinedModel } from '../rotating-model/outline.js';

const endpoint = '../gcode-viz/wall-preview.json';
// Firmware can update the auxiliary param while the same plate is running.
function samePlate(first, second) {
  if (first === second) return true;
  const saved = JSON.parse(first);
  const current = JSON.parse(second);
  return Boolean(saved[0] && saved[4] && saved[8] && current[8]) &&
    saved.length === current.length &&
    saved.every((value, index) => index === 5 || value === current[index]);
}
async function telemetry() {
  const response = await fetch('/data.json', {cache:'no-store', signal:AbortSignal.timeout(4000)});
  const data = await response.json();
  return data.print || {};
}

export async function startPreview(rotating, startOriginal) {
  let signature, displayed, original = false, polling = false;
  async function check() {
    if (polling) return;
    polling = true;
    try {
      const print = await telemetry();
      const job = window.BBGcodeJob.describe(print).key;
      if (displayed && (!samePlate(displayed.job, job) || ['IDLE','FAILED'].includes(print.gcode_state))) {
        location.reload(); return;
      }
      if (displayed) { displayed.progress(print); return; }
      if (!['IDLE','FAILED'].includes(print.gcode_state)) {
        const head = await fetch(endpoint,{method:'HEAD', cache:'no-store',signal:AbortSignal.timeout(4000)});
        const version = job + head.headers.get('etag') + head.headers.get('last-modified');
        if (head.ok && version !== signature) {
          const response = await fetch(endpoint,{cache:'no-store',signal:AbortSignal.timeout(10000)});
          const model = await response.json();
          if (samePlate(model.job, job)) {
            if (original) { location.reload(); return; }
            displayed = render(model, rotating);
            displayed.progress(print);
            return;
          }
          signature = version;
        }
      }
    } catch (error) { console.debug('Exterior preview unavailable',error.message); }
    finally { polling = false; }
    if (!original && !displayed) { original = true; startOriginal(); }
  }
  await check();
  setInterval(check, displayed ? 2500 : 10000);
}

function render(model, rotating) {
  // Only the managed encoder can claim a separately composited model slot.
  // Keep the browser renderer for the editor and ordinary /live previews.
  function claimSlot() {
    if (!rotating || !window.bbStreamOverlay || !window.frameElement?.dataset.turntable) return false;
    window.frameElement.dataset.wallJob = model.job;
    window.addEventListener('pagehide', () => {
      if (window.frameElement) delete window.frameElement.dataset.wallJob;
    }, {once:true});
    const label = document.getElementById('status');
    Object.assign(label.style,{inset:'auto 0 0',fontSize:'12px',padding:'6px'});
    label.textContent = 'Exterior wall preview';
    return true;
  }
  if (claimSlot()) return {job:model.job, progress() {}};
  const positions=[], colors=[], ends=[];
  const palette=model.colors.map(hex=>new THREE.Color(hex));
  for (const layer of model.layers) {
    for (const [tool,...xy] of layer.paths) {
      const color=palette[tool] || new THREE.Color('#aaaaaa');
      for (let i=2;i<xy.length;i+=2) {
        positions.push(xy[i-2]/10,layer.z,-xy[i-1]/10,xy[i]/10,layer.z,-xy[i+1]/10);
        colors.push(color.r,color.g,color.b,color.r,color.g,color.b);
      }
    }
    ends.push(positions.length/3);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  geometry.computeBoundingSphere();
  const {center,radius}=geometry.boundingSphere;
  const canvas=document.querySelector('canvas');
  const renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:!window.bbStreamOverlay});
  renderer.setClearColor(0,0);
  const drawModel = rotating ? outlinedModel(renderer) : null;
  const scene=new THREE.Scene();
  scene.add(new THREE.LineSegments(geometry,new THREE.LineBasicMaterial({vertexColors:true})));
  const camera=new THREE.OrthographicCamera(-1,1,1,-1,0.1,Math.max(1000,radius*10));
  const label=document.querySelector(rotating?'#status':'#syncStatus');
  document.getElementById('gcodeOverlay')?.style.setProperty('display','none');
  if(rotating) Object.assign(label.style,{inset:'auto 0 0',fontSize:'12px',padding:'6px'});
  let last=0, dirty=true;
  function draw(time) {
    if (claimSlot()) {
      canvas.style.visibility = 'hidden';
      renderer.dispose();
      return;
    }
    if(rotating) requestAnimationFrame(draw);
    if(document.hidden || !canvas.clientWidth || !canvas.clientHeight || (rotating && time-last<(window.bbStreamOverlay ? 500 : 100))) return;
    last=time;
    const width=canvas.clientWidth,height=canvas.clientHeight,ratio=width/height;
    if(dirty || canvas.width!==width || canvas.height!==height) {
      renderer.setSize(width,height,false);
      const span=Math.max(1,radius)*1.05;
      camera.top=span/Math.min(1,ratio); camera.bottom=-camera.top;
      camera.right=camera.top*ratio; camera.left=-camera.right; camera.updateProjectionMatrix();
      dirty=false;
    }
    const angle=rotating ? time*0.00018 : 0.7;
    camera.position.set(center.x+Math.sin(angle)*radius*3,center.y+radius*2,center.z+Math.cos(angle)*radius*3);
    camera.lookAt(center);
    if (drawModel) drawModel(scene, camera, radius);
    else renderer.render(scene, camera);
  }
  if(rotating) requestAnimationFrame(draw);
  else new ResizeObserver(()=>draw(performance.now())).observe(canvas);
  return {job:model.job,progress(print) {
    const completed=print.gcode_state==='FINISH'?ends.length:Math.max(0, Math.min(ends.length,(Number(print.layer_num)||0)-1));
    geometry.setDrawRange(0, rotating ? positions.length/3 : (ends[completed-1]||0));
    label.textContent=rotating?'Exterior wall preview':`Exterior walls · ${completed} completed layers`;
    if(!rotating) draw(performance.now());
  }};
}
