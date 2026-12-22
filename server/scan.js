// Finds devices on the local network: an SSH check on every address, then names (mDNS) and hardware makers (ARP table).
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { cleanName } from './shell.js';

// Address blocks registered to Raspberry Pi.
const PI_OUIS = new Set(['b8:27:eb', 'dc:a6:32', 'e4:5f:01', '28:cd:c1', 'd8:3a:dd', '2c:cf:67', '88:a2:9e']);

const toInt = (ip) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

export function isPrivate(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** "192.168.1.0/24" to its usable addresses. Private networks only, and never more than 1022 addresses. */
export function expandSubnet(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(cidr).trim());
  if (!m || net.isIP(m[1]) !== 4) throw new Error(`"${cidr}" is not a network like 192.168.1.0/24`);
  if (!isPrivate(m[1])) throw new Error(`${cidr} is not a private network, so pi-c2 won't scan it`);
  const bits = Number(m[2]);
  if (bits < 22 || bits > 30) throw new Error(`${cidr} is too large or too small: use /22 to /30`);
  const size = 2 ** (32 - bits);
  const base = Math.floor(toInt(m[1]) / size) * size;
  return Array.from({ length: size - 2 }, (_, i) => toIp(base + i + 1));
}

export function localSubnets(interfaces = os.networkInterfaces()) {
  const found = new Set();
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivate(a.address) || a.address.startsWith('169.254.')) continue;
      const bits = Number(a.cidr?.split('/')[1] || 24);
      if (bits > 30) continue;
      // On a very large network look only at this computer's own neighbourhood.
      found.add(`${a.address}/${bits < 22 ? 24 : bits}`);
    }
  }
  return [...found];
}

/** Is SSH answering? "alive" means the machine is there but refused the connection. */
export function checkSsh(host, port = 22, timeout = 900) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let state = 'none';
    const done = (r) => { clearTimeout(timer); sock.destroy(); resolve(r); };
    const timer = setTimeout(() => done({ state }), timeout);
    // Some servers are slow to say hello, so an open port counts even without a banner.
    sock.on('connect', () => { state = 'open'; });
    sock.once('data', (d) => done({ state: 'open', banner: d.toString('latin1').split(/\r?\n/)[0].slice(0, 100) }));
    sock.on('error', (err) => done({ state: err.code === 'ECONNREFUSED' ? 'alive' : state }));
    sock.on('close', () => done({ state }));
  });
}

export async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

export function parseArp(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const ip = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(line)?.[1];
    const mac = /\b([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})\b/i.exec(line)?.[1];
    if (!ip || !mac) continue;
    // macOS prints "dc:a6:32:7:8:9": put the missing zeros back.
    const full = mac.toLowerCase().split(/[:-]/).map((b) => b.padStart(2, '0')).join(':');
    if (full === '00:00:00:00:00:00' || full === 'ff:ff:ff:ff:ff:ff' || Number(ip.split('.')[0]) >= 224) continue;
    out.set(ip, full);
  }
  return out;
}

async function arpTable() {
  if (process.platform === 'linux') return parseArp(await fs.readFile('/proc/net/arp', 'utf8').catch(() => ''));
  return new Promise((resolve) => {
    execFile('arp', [process.platform === 'win32' ? '-a' : '-an'], { timeout: 5000 }, (_err, out) => resolve(parseArp(out || '')));
  });
}

export function reverseQuery(ip) {
  const labels = [...ip.split('.').reverse(), 'in-addr', 'arpa'];
  return Buffer.concat([
    Buffer.from([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    ...labels.map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])),
    Buffer.from([0, 0, 12, 0, 1]),
  ]);
}

function readName(buf, at) {
  const labels = [];
  let end = -1;
  for (let hops = 0; hops < 64; hops++) {
    const len = buf[at];
    if (len === undefined) return null;
    if (len === 0) return { name: labels.join('.'), end: end < 0 ? at + 1 : end };
    if (len >= 0xc0) {
      if (at + 1 >= buf.length) return null;
      if (end < 0) end = at + 2;
      at = ((len & 0x3f) << 8) | buf[at + 1];
    } else {
      labels.push(buf.toString('utf8', at + 1, at + 1 + len));
      at += len + 1;
    }
  }
  return null;
}

/** The first PTR name in a DNS answer, or null. */
export function parsePtr(buf) {
  if (buf.length < 12) return null;
  let at = 12;
  for (let i = buf.readUInt16BE(4); i > 0; i--) { const n = readName(buf, at); if (!n) return null; at = n.end + 4; }
  for (let i = buf.readUInt16BE(6); i > 0; i--) {
    const n = readName(buf, at);
    if (!n || n.end + 10 > buf.length) return null;
    if (buf.readUInt16BE(n.end) === 12) return readName(buf, n.end + 10)?.name || null;
    at = n.end + 10 + buf.readUInt16BE(n.end + 8);
  }
  return null;
}

/** Ask the device itself for its name (Raspberry Pi OS answers), then the router. */
async function nameOf(ip) {
  const fromDevice = await new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (v) => { clearTimeout(timer); sock.close(); resolve(v); };
    const timer = setTimeout(() => done(null), 900);
    sock.on('error', () => done(null));
    sock.on('message', (m, from) => { if (from.address === ip) done(parsePtr(m)); });
    sock.send(reverseQuery(ip), 5353, ip, (err) => { if (err) done(null); });
  });
  if (fromDevice) return fromDevice.replace(/\.local$/, '');
  const slow = new Promise((resolve) => setTimeout(resolve, 900, []));
  const [fromRouter] = await Promise.race([dns.reverse(ip).catch(() => []), slow]);
  return fromRouter ? fromRouter.split('.')[0] : '';
}

/** `known` = addresses that had SSH before: they get a second, longer chance, because one lost packet is common on Wi-Fi. */
export async function scanNetwork({ extraSubnets = [], known = [], probeHostKey }) {
  const subnets = [...localSubnets(), ...extraSubnets];
  const own = new Set(Object.values(os.networkInterfaces()).flat().map((a) => a.address));
  const hosts = [...new Set(subnets.flatMap(expandSubnet))].filter((ip) => !own.has(ip));
  const checked = await pool(hosts, 128, async (host) => ({ host, ...(await checkSsh(host)) }));
  const arp = await arpTable();
  await Promise.all(checked.filter((d) => d.state === 'none' && (known.includes(d.host) || arp.has(d.host))).map(async (d) => Object.assign(d, await checkSsh(d.host, 22, 2500))));
  const inScan = new Set(hosts);
  const devices = checked.filter((d) => d.state === 'open' || arp.has(d.host));
  for (const [host] of arp) if (!inScan.has(host)) arp.delete(host);

  return pool(devices, 32, async (d) => {
    const ssh = d.state === 'open';
    const mac = arp.get(d.host) || '';
    const [name, hostKey] = await Promise.all([nameOf(d.host), ssh ? probeHostKey(d.host, 22) : null]);
    const isPi = PI_OUIS.has(mac.slice(0, 8)) || /raspbian/i.test(d.banner || '') || /raspberry/i.test(name);
    return { host: d.host, port: 22, ssh, banner: cleanName(d.banner), mac, name: cleanName(name), isPi, hostKey };
  });
}
