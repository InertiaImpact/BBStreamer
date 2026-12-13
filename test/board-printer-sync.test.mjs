import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { NativeBoard } from '../src/native-board.mjs';

test('managed board receives only its matching printer and avoids redundant updates', async () => {
  let saved = { printer: { type: 'H2C' }, cloudAuth: { enabled: false } }, code = '', writes = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'PUT') {
      let body = ''; for await (const chunk of req) body += chunk;
      const update = JSON.parse(body); code = update.printer.accessCode;
      saved.printer = { ...saved.printer, ...update.printer }; writes++;
      res.end('{}'); return;
    }
    res.end(JSON.stringify(req.url === '/api/printer-credentials' ? { accessCode: code } : saved));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const board = new NativeBoard(() => {}); board.port = server.address().port;
    const printers = { h2c: { name: 'H2C', host: '10.1.0.13', port: 8883, serial: 'ABC', overlay: `http://127.0.0.1:${board.port}/live` },
      other: { overlay: 'http://127.0.0.1:9999/live' } };
    await board.syncPrinter(printers, { printers: { h2c: 'example' } });
    assert.equal(saved.printer.url, '10.1.0.13');
    assert.equal(saved.printer.type, 'H2C');
    assert.equal(code, 'example');
    await board.syncPrinter(printers, { printers: { h2c: 'example' } });
    assert.equal(writes, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
