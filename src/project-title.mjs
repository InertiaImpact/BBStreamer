import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Writable } from 'node:stream';

export const isProfile = name => /^\d+(?:[.,]\d+)?\s*mm\s+layer,\s*\d+\s+walls?,\s*\d+(?:[.,]\d+)?%\s+infill$/i.test(name);

export function modelTitle(xml) {
  const value = xml.match(/<metadata\b[^>]*\bname=["']Title["'][^>]*>([^<]{1,512})<\/metadata>/i)?.[1];
  const title = value?.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key])
    .replace(/\s+/g, ' ').trim().slice(0, 100);
  return title && !isProfile(title) && !/^(?:untitled|default)$|:\/\/|[\x00-\x1f]/i.test(title) ? title : null;
}

function extractTitle(zip, bytes) {
  return new Promise((resolve, reject) => {
    zip.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error) return reject(error);
      archive.once('error', reject);
      archive.once('end', () => resolve(null));
      if (archive.entryCount > 20000) { archive.close(); return resolve(null); }
      archive.on('entry', entry => {
        if (entry.fileName !== '3D/3dmodel.model') return archive.readEntry();
        if (entry.uncompressedSize > 8 * 1024 * 1024) { archive.close(); return resolve(null); }
        archive.openReadStream(entry, (err, stream) => {
          archive.close();
          if (err) return reject(err);
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.once('error', reject);
          stream.once('end', () => resolve(modelTitle(Buffer.concat(chunks).toString('utf8'))));
        });
      });
      archive.readEntry();
    });
  });
}

// Reconnecting mid-print can omit the original archive checksum. In that
// case compare the exact plate bytes against the board's current job.
export async function verifyPlate(response, job, plate) {
  if (!response.ok || !response.body) throw Error('Waiting for the active plate');
  let offset = 0;
  try {
    const [, task, subtask, name] = JSON.parse(decodeURIComponent(response.headers.get('x-gcode-job')));
    if (String(subtask) !== job.identity.subtask || (job.identity.task && String(task) !== job.identity.task) ||
        name !== job.printName) throw Error('Print changed');
    for await (const chunk of response.body) {
      if (!plate.subarray(offset, offset + chunk.length).equals(chunk)) throw Error('Plate changed');
      offset += chunk.length;
    }
    if (!offset || offset !== plate.length) throw Error('Incomplete plate');
  } finally { await response.body.cancel().catch(() => {}); }
}

export async function projectTitle(board, printer, accessCode, job) {
  if (!board.folder || !accessCode || !isProfile(job.printName)) return null;
  const url = new URL(printer.overlay);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || Number(url.port) !== board.port) return null;
  const { print } = JSON.parse(await readFile(join(board.data, 'data.json'), 'utf8'));
  const digest = String(print?.md5 || '').toLowerCase();
  if (!job.identity.subtask || String(print?.subtask_id) !== job.identity.subtask ||
      print.subtask_name !== job.printName) throw Error('Waiting for print metadata');
  const require = createRequire(join(board.folder, 'package.json'));
  const client = new (require('basic-ftp').Client)(10000);
  const timer = setTimeout(() => client.close(), 30000);
  const chunks = [];
  let archiveDigest;
  try {
    await client.access({ host: printer.host, port: 990, user: 'bblp', password: accessCode,
      secure: 'implicit', secureOptions: { rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } });
    const path = '/cache/' + job.printName + '.gcode.3mf';
    const limit = 32 * 1024 * 1024;
    if (await client.size(path) > limit) return null;
    let size = 0;
    const hash = createHash('md5');
    await client.downloadTo(new Writable({ write(chunk, encoding, done) {
      size += chunk.length;
      if (size > limit) return done(Error('Archive too large'));
      hash.update(chunk);
      chunks.push(chunk);
      done();
    } }), path);
    archiveDigest = hash.digest('hex');
    if (digest && archiveDigest !== digest) throw Error('Archive changed');
  } finally { clearTimeout(timer); client.close(); }
  const archive = Buffer.concat(chunks);
  const title = await extractTitle(require('yauzl'), archive);
  if (title && !digest) {
    const { describe, extractPlateGcode } = require('./src/services/printerFiles.js');
    const plate = await extractPlateGcode(archive, describe(print));
    const response = await fetch(new URL('/api/gcode/current', url), {
      redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    await verifyPlate(response, job, plate);
  }
  if (title) await writeFile(join(board.folder, 'public/widgets/project-title.json'),
    JSON.stringify({ digest: archiveDigest, subtask: job.identity.subtask, title }));
  return title;
}

export async function installTitleWidget(folder) {
  const path = join(folder, 'public/widgets/print-info/INFO_script.js');
  let source = await readFile(path, 'utf8');
  const original = '$("#printModelName").text(telemetryObject.subtask_name);';
  const replacement = '$("#printModelName").text(projectName(telemetryObject));';
  const start = source.indexOf('\nlet projectCache, nextProjectCheck = 0;');
  if (start >= 0 && source.includes(replacement)) source = source.slice(0, start).replace(replacement, original);
  if (!source.includes(original)) return;
  await writeFile(path, source.replace(original, replacement) + `
let projectCache, nextProjectCheck = 0;
function projectName(print) {
  const digest = String(print.md5 || '').toLowerCase();
  if (projectCache?.subtask === String(print.subtask_id) && (!digest || projectCache.digest === digest)) return projectCache.title;
  if (Date.now() >= nextProjectCheck && /% *infill$/i.test(print.subtask_name)) {
    nextProjectCheck = Date.now() + 15000;
    fetch('/widgets/project-title.json', { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null).then(data => { projectCache = data; }).catch(() => {});
  }
  return print.subtask_name;
}
`);
}
