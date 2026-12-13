const maxBytes = 128 * 1024 * 1024;
const maxLine = 1024 * 1024;

function matchesJob(header, job) {
  let key;
  try { key = JSON.parse(decodeURIComponent(header || '')); } catch { return false; }
  if (!Array.isArray(key) || key.length < 5) return false;
  let matched = false;
  for (const [expected, actual] of [[job.identity?.task, key[1]], [job.identity?.subtask, key[2]]]) {
    if (!expected || !actual) continue;
    if (String(expected) !== String(actual)) return false;
    matched = true;
  }
  if (!matched && job.printName && key[3]) matched = String(key[3]).trim() === job.printName.trim();
  return matched;
}

// Bambu Studio emits OF/NF and ON/NN in NOZZLE_CHANGE_START comments.
// These describe the sliced plan, not events observed on the printer.
export async function readPlannedChanges(overlay, job, fetcher = fetch) {
  const url = new URL('/api/gcode/current', overlay);
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Sliced print file is not available yet.');
  }
  if (!matchesJob(response.headers.get('x-gcode-job'), job)) {
    await response.body.cancel();
    throw new Error('Sliced file does not match this print.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', bytes = 0, markers = 0, filament = 0, nozzle = 0, model = '';
  const consume = line => {
    const modelMatch = line.match(/^;\s*printer_model\s*=\s*(.+?)\s*$/i);
    if (modelMatch) model = modelMatch[1];
    const match = line.match(/^;\s*NOZZLE_CHANGE_START\s+OF(-?\d+)\s+NF(-?\d+)\s+ON(-?\d+)\s+NN(-?\d+)\s*$/i);
    if (!match) return;
    markers++;
    if (match[1] !== match[2]) filament++;
    if (match[3] !== match[4]) nozzle++;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Sliced print file exceeds the statistics limit.');
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, end).replace(/\r$/, ''));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > maxLine) throw new Error('Sliced print file contains an oversized line.');
    }
    buffer += decoder.decode();
    if (buffer) consume(buffer);
  } finally { await reader.cancel().catch(() => {}); }
  // Absence of markers is ambiguous: some slicers omit them altogether.
  if (!markers || !/\bH2C\b/i.test(model)) return { available: false };
  return { available: true, filament, nozzle, source: 'H2C sliced file' };
}
