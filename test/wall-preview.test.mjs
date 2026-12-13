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
