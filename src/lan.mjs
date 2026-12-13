import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

const ipv4Number = ip => ip.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);

export function lanBinding(address, interfaces = networkInterfaces(), allowedCidrs) {
  const entry = Object.values(interfaces).flat().find(item =>
    item?.family === 'IPv4' && !item.internal && item.address === address);
  const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
  const prefix = Number(entry?.cidr?.split('/')[1]);
  if (!entry || !privateAddress || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) {
    throw new Error('The saved LAN address is unavailable. Use --lan-address with the PC’s current private IPv4 address.');
  }
  const ranges = (allowedCidrs ? allowedCidrs.split(',') : [entry.cidr]).map(cidr => {
    const [networkAddress, length] = cidr.trim().split('/');
    const bits = Number(length);
    if (!isIPv4(networkAddress) || !Number.isInteger(bits) || bits < 8 || bits > 32) {
      throw new Error('Enter private IPv4 ranges in CIDR notation for dashboard access.');
    }
    const mask = (-1 << (32 - bits)) >>> 0;
    const network = (ipv4Number(networkAddress) & mask) >>> 0;
    const last = (network | (~mask >>> 0)) >>> 0;
    const privateRange = (network >= ipv4Number('10.0.0.0') && last <= ipv4Number('10.255.255.255')) ||
      (network >= ipv4Number('172.16.0.0') && last <= ipv4Number('172.31.255.255')) ||
      (network >= ipv4Number('192.168.0.0') && last <= ipv4Number('192.168.255.255'));
    if (!privateRange) {
      throw new Error('Dashboard access ranges must stay within private IPv4 addresses.');
    }
    if (allowedCidrs && network !== ipv4Number(networkAddress)) {
      throw new Error('Dashboard access ranges must begin at the network address.');
    }
    return { mask, network };
  });
  return {
    address,
    includes(remote) {
      return isIPv4(remote) && ranges.some(({ mask, network }) => ((ipv4Number(remote) & mask) >>> 0) === network);
    },
  };
}

