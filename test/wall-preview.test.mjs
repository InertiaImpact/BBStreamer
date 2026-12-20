import test from 'node:test';
import assert from 'node:assert/strict';
import { wallPreview } from '../src/wall-preview.mjs';

test('exterior preview keeps layer and tool identity, corners and disconnected walls', () => {
  const preview = wallPreview(Buffer.from([
    '; filament_colour = #112233;#445566','T1 H-1','M83','; CHANGE_LAYER','; Z_HEIGHT: 0.20',
    'G0 X5 Y5','; FEATURE: Outer wall','G1 X6 E.1','G1 X7 E.1','G1 Y7 E.1',
    'G0 X10','G1 Y10 E.2','; FEATURE: Sparse infill','G1 X0 E1',
    '; CHANGE_LAYER','; Z_HEIGHT: 0.40','T0','; FEATURE: Outer wall','G1 X1 E.1'
  ].join('\n')));
  assert.deepEqual(preview.colors,['#112233','#445566']);
  assert.deepEqual(preview.layers,[
    { z:0.2, paths:[[1,50,50,70,50,70,70],[1,100,70,100,100]] },
    { z:0.4, paths:[[0,0,100,10,100]] }
  ]);
});

test('large previews retain overhangs and top surfaces while keeping original layer numbers', () => {
  const lines = ['M83'];
  for (let i = 0; i < 300; i++) {
    lines.push('; CHANGE_LAYER', `; Z_HEIGHT: ${i * 0.2}`, 'G0 X0 Y0',
      '; FEATURE: Overhang wall', 'G1 X2 E.1',
      '; FEATURE: Top surface', 'G1 Y2 E.1',
      '; FEATURE: Support', 'G1 X4 E.1');
  }
  const preview = wallPreview(Buffer.from(lines.join('\n')));
  assert.equal(preview.layers.length, 300);
  assert.equal(preview.layers[0].paths.length, 2);
  assert.equal(preview.layers[1].paths.length, 1);
  assert.equal(preview.layers[299].paths.length, 2);
  assert.ok(preview.points < 1800);
});
