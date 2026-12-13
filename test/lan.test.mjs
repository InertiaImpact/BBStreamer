import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lanBinding } from '../src/lan.mjs';

const interfaces = {
  eth0: [{ family: 'IPv4', internal: false, address: '10.1.20.151', cidr: '10.1.20.151/24' }],
};

test('LAN dashboard defaults to the interface subnet', () => {
  const binding = lanBinding('10.1.20.151', interfaces);
  assert.equal(binding.includes('10.1.20.42'), true);
  assert.equal(binding.includes('10.1.0.3'), false);
});

test('configured private CIDR permits routed local subnets', () => {
  const binding = lanBinding('10.1.20.151', interfaces, '10.0.0.0/8');
  assert.equal(binding.includes('10.1.0.3'), true);
  assert.equal(binding.includes('10.1.20.42'), true);
  assert.equal(binding.includes('11.1.0.3'), false);
});

test('access ranges must be aligned and wholly private', () => {
  assert.throws(() => lanBinding('10.1.20.151', interfaces, '10.1.0.0/8'), /network address/);
  assert.throws(() => lanBinding('10.1.20.151', interfaces, '192.0.0.0/8'), /private IPv4/);
});
