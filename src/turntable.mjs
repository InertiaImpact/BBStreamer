import { parentPort, workerData } from 'node:worker_threads';

// Orthographic turntable for the small transparent video layer. Transform each
// vertex once, depth-test the wall segments, then shade visible pixels only.
export function turntable(model, width, height) {
  const points = [], colors = [], starts = [];
  const palette = model.colors.map(hex => parseInt(hex.slice(1), 16));
  let xmin = Infinity, ymin = Infinity, zmin = Infinity;
  let xmax = -Infinity, ymax = -Infinity, zmax = -Infinity;
  for (const layer of model.layers) {
    for (const path of layer.paths) {
      for (let i = 1; i + 1 < path.length; i += 2) {
        const x = path[i]/10, y = layer.z, z = -path[i+1]/10;
        xmin = Math.min(xmin,x); xmax = Math.max(xmax,x);
        ymin = Math.min(ymin,y); ymax = Math.max(ymax,y);
        zmin = Math.min(zmin,z); zmax = Math.max(zmax,z);
        starts.push(i === 1);
        points.push(x,y,z);
        colors.push(palette[path[0]] ?? 0xaaaaaa);
      }
    }
  }
  if (!colors.length) throw new Error('Empty plate');
  const xyz = new Float32Array(points), rgb = new Uint32Array(colors), penUp = new Uint8Array(starts);
  let radius = 0;
  for (let i = 0; i < xyz.length; i += 3) {
    xyz[i] -= (xmin+xmax)/2;
    xyz[i+1] -= (ymin+ymax)/2;
    xyz[i+2] -= (zmin+zmax)/2;
    radius = Math.max(radius, Math.hypot(xyz[i],xyz[i+1],xyz[i+2]));
  }
  const scale = (Math.min(width,height)-6)/(2.1*Math.max(radius,1));
  for (let i = 0; i < xyz.length; i++) xyz[i] *= scale;
  const depth = new Float32Array(width*height), tint = new Uint32Array(width*height);
  const neighbors = [-1,1,-width,width];
  const tilt = 2/Math.sqrt(13), upright = 3/Math.sqrt(13);
  const shade = new Uint8Array(256);
  for (let i = 0; i < 256; i++) shade[i] = Math.round(255*Math.pow(i/255, 1/2.2));
  return angle => {
    const pixels = new Uint8Array(width*height*4);
    const s = Math.sin(angle), c = Math.cos(angle);
    depth.fill(-1e6);
    let px = 0, py = 0, pz = 0;
    for (let i = 0, j = 0; i < xyz.length; i += 3, j++) {
      const side = xyz[i]*s + xyz[i+2]*c;
      const x = width/2 + xyz[i]*c - xyz[i+2]*s;
      const y = height/2 + side*tilt - xyz[i+1]*upright;
      const z = side*upright + xyz[i+1]*tilt;
      const dx = x-px, dy = y-py, dz = z-pz;
      const steps = penUp[j] ? 1 : Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))));
      for (let k = 0; k < steps; k++) {
        const f = k/steps;
        const index = ((y-dy*f)|0)*width + ((x-dx*f)|0);
        const d = z-dz*f;
        if (d > depth[index]) { depth[index] = d; tint[index] = rgb[j]; }
      }
      px = x; py = y; pz = z;
    }
    for (let y = 2; y < height-2; y++) {
      for (let p = y*width+2; p < (y+1)*width-2; p++) {
        let hit = p;
        if (depth[p] < -1e5) {
          for (const offset of neighbors) if (depth[p+offset] > depth[hit]) hit = p+offset;
          if (hit === p) continue;
        }
        const z = depth[hit], l = depth[p-2], r = depth[p+2], u = depth[p-width*2], d = depth[p+width*2];
        const edge = Math.min(1,Math.max(0,(z-Math.min(l,r,u,d)-4)/7));
        const nx = Math.max(-2,Math.min(2,(l-r)/4)), ny = Math.max(-2,Math.min(2,(d-u)/4));
        const light = 0.35 + 0.65*Math.max(0,(0.75-0.55*nx+0.75*ny)/Math.sqrt(1.4275*(1+nx*nx+ny*ny)));
        const gain = shade[Math.round(255*light)]/255*(1-edge*0.72);
        const color = tint[hit];
        // A small neutral highlight reveals contours on near-black filament.
        pixels[p*4] = Math.max(color>>16, 34)*gain + edge*9;
        pixels[p*4+1] = Math.max((color>>8)&255, 34)*gain + edge*11;
        pixels[p*4+2] = Math.max(color&255, 34)*gain + edge*16;
        pixels[p*4+3] = 255;
      }
    }
    return pixels;
  };
}

if (parentPort && workerData?.turntable) {
  const {width,height} = workerData;
  let render, current;
  parentPort.on('message', async ({job, frame}) => {
    if (job !== undefined) {
      if (current === job) return;
      current = job;
      render = null;
      if (!job) return;
      try {
        const response = await fetch('http://127.0.0.1:8081/widgets/gcode-viz/wall-preview.json', {
          signal: AbortSignal.timeout(8000), redirect: 'error'
        });
        const model = await response.json();
        if (current === job && model.job === job) render = turntable(model,width,height);
        else if (current === job) current = null;
      } catch { if (current === job) current = null; }
      return;
    }
    if (!render) return parentPort.postMessage(null);
    const pixels = render(frame * 0.006);
    parentPort.postMessage(pixels, [pixels.buffer]);
  });
}
