import { createRequire } from 'node:module';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Coordinates are stored in tenths of a millimeter. Each path belongs to one
// physical layer and one filament. Travel and purge moves never join contours.
export function wallPreview(bytes) {
  const layers = [], colors = [];
  let layer, wall = false, tool = 0, x, y, e = 0, relative = false, relativeE = true, path;
  let points = 0;
  // Spread detail across the entire height on large prints. Empty entries
  // preserve the original layer numbers used by the progress display.
  const marker = Buffer.from('; CHANGE_LAYER');
  let totalLayers = 0, scan = 0;
  while ((scan = bytes.indexOf(marker, scan)) !== -1) { totalLayers++; scan += marker.length; }
  const layerStep = Math.max(1, Math.ceil(totalLayers / 256));
  let layerNumber = -1, selected = false;
  function finish() {
    if (!path) return;
    const last = path.length - 2;
    // Iterative Douglas-Peucker keeps corners and endpoints without recursion.
    const keep = new Set([1, last]), stack = [[1, last]];
    while (stack.length) {
      const [a,b] = stack.pop(), dx = path[b]-path[a], dy = path[b+1]-path[a+1];
      const length = dx*dx + dy*dy;
      let best = 9, index;
      for (let i=a+2; i<b; i+=2) {
        const px=path[i]-path[a], py=path[i+1]-path[a+1];
        const t=length ? Math.max(0,Math.min(1,(px*dx+py*dy)/length)) : 0;
        const distance=(px-t*dx)**2+(py-t*dy)**2;
        if (distance>best) { best=distance; index=i; }
      }
      if (index !== undefined) { keep.add(index); stack.push([a,index],[index,b]); }
    }
    const result=[path[0]];
    for (const i of [...keep].sort((a,b)=>a-b)) result.push(path[i],path[i+1]);
    points += keep.size;
    if (points > 450000) throw Error('Preview exceeds the geometry budget');
    layer.paths.push(result);
    path=undefined;
  }
  for (let start=0; start<bytes.length;) {
    const newline=bytes.indexOf(10,start), end=newline<0?bytes.length:newline;
    const line=bytes.toString('utf8',start,end).trim();
    start=end+1;
    if (line.startsWith(';')) {
      if (line.startsWith('; FEATURE:')) {
        finish();
        wall=(selected && /^; FEATURE: (?:Outer wall|Overhang wall|Bridge)$/.test(line)) ||
          /^; FEATURE: (?:Top surface|Bottom surface)$/.test(line);
      }
      else if (line === '; CHANGE_LAYER') {
        finish(); wall=false; layerNumber++;
        selected = layerNumber % layerStep === 0 || layerNumber === totalLayers - 1;
        layer={z:0,paths:[]}; layers.push(layer);
      }
      else if (line.startsWith('; Z_HEIGHT:') && layer) layer.z=Number(line.slice(11));
      else if (line.startsWith('; filament_colour =')) colors.push(...line.slice(19).trim().split(';').map(c=>/^#[\da-f]{6}$/i.test(c)?c:'#aaaaaa'));
      continue;
    }
    if (/^T\d+\b/.test(line)) { finish(); wall=false; const n=parseInt(line.slice(1)); if(n<256) tool=n; continue; }
    if (/^M8[23]\b/.test(line)) { relativeE=line.startsWith('M83'); continue; }
    if (/^G9[01]\b/.test(line)) { relative=line.startsWith('G91'); continue; }
    if (!/^G(?:0?[0123]|92)\s/.test(line)) continue;
    const reset=line.startsWith('G92'), ox=x, oy=y, oldE=e;
    let hasE=false;
    for (const m of line.split(';',1)[0].matchAll(/\s([XYE])(-?[\d.]+)/g)) {
      const n=Number(m[2]);
      if(m[1]==='X') x=relative&&!reset ? x+n : n;
      if(m[1]==='Y') y=relative&&!reset ? y+n : n;
      if(m[1]==='E') { e=relativeE&&!reset ? e+n : n; hasE=true; }
    }
    if (!layer || !wall || (ox===x && oy===y)) continue;
    if(reset || !hasE || e<=oldE || ![ox,oy,x,y].every(Number.isFinite)) { finish(); continue; }
    path ??= [tool,Math.round(ox*10),Math.round(oy*10)];
    path.push(Math.round(x*10),Math.round(y*10));
  }
  finish();
  if (!points) throw Error('No printable exterior walls found');
  return {colors,layers,points};
}

export async function generate(board, data) {
  const {describe,fetchPlateGcode,LIMITS}=createRequire(import.meta.url)(join(resolve(board),'src/services/printerFiles.js'));
  const current=async()=>describe(JSON.parse(await readFile(join(data,'data.json'))).print);
  const job=await current();
  const printer=JSON.parse(await readFile(join(data,'config.json'))).printer;
  // The exterior-only preview is bounded independently from the interactive
  // full toolpath viewer. Large plates can exceed the latter's 64 MiB cap.
  const bytes=await fetchPlateGcode({host:printer.url,model:printer.model||printer.type,accessCode:printer.accessCode,job,limits:{...LIMITS,gcode:512*1024*1024}});
  const preview=wallPreview(bytes);
  if ((await current()).key!==job.key) throw Error('Print changed');
  const dest=join(board,'public/widgets/gcode-viz/wall-preview.json');
  const temp=dest+'.'+process.pid+'.tmp';
  await writeFile(temp,JSON.stringify({job:job.key,...preview}));
  await rename(temp,dest);
  return {layers:preview.layers.length,points:preview.points};
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  generate(...process.argv.slice(2)).then(console.log).catch(err=>{console.error(err.code||'Preview unavailable');process.exitCode=1;});
}
