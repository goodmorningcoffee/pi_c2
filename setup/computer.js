// What this computer is, what is installed on it, and which way of running pi-c2 fits it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/** Output of a command, or null when it is missing or fails. */
export const ask = (cmd, args, timeout = 8000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout }, (err, out) => resolve(err ? null : out.trim()));
});
const read = (file) => { try { return fs.readFileSync(file, 'utf8').replace(/\0/g, '').trim(); } catch { return ''; } };

export async function inspect() {
  const { platform, env } = process;
  const [docker, compose, aws, profiles, brand, model, userManager] = await Promise.all([
    ask('docker', ['version', '--format', '{{.Server.Version}}']),
    ask('docker', ['compose', 'version', '--short']),
    ask('aws', ['--version']),
    ask('aws', ['configure', 'list-profiles']), // names only: pi-c2 never reads the AWS credentials file
    platform === 'darwin' ? ask('sysctl', ['-n', 'machdep.cpu.brand_string']) : null,
    platform === 'darwin' ? ask('system_profiler', ['SPHardwareDataType'], 15000) : null,
    platform === 'linux' ? ask('systemctl', ['--user', 'show-environment']) : null,
  ]);
  const mac = /Model Name: (.+)/.exec(model || '')?.[1];
  const pi = read('/proc/device-tree/model');
  const vendor = read('/sys/class/dmi/id/sys_vendor');
  return {
    platform, arch: process.arch,
    model: pi || [mac, brand].filter(Boolean).join(', ') || [vendor, read('/sys/class/dmi/id/product_name')].filter(Boolean).join(' ') || os.hostname(),
    system: platform === 'darwin' ? `macOS ${await ask('sw_vers', ['-productVersion']) || ''}`.trim() : /PRETTY_NAME="?([^"\n]+)/.exec(read('/etc/os-release'))?.[1] || `${os.type()} ${os.release()}`,
    memoryMb: Math.round(os.totalmem() / 1024 ** 2),
    isPi: /raspberry pi/i.test(pi), isEc2: /amazon ec2/i.test(vendor), isLaptop: /macbook/i.test(mac || '') || fs.existsSync('/sys/class/power_supply/BAT0'),
    inContainer: fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv'),
    isWsl: /microsoft/i.test(read('/proc/version')),
    headless: platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY,
    overSsh: !!env.SSH_CONNECTION,
    node: process.versions.node,
    docker: docker && compose ? docker : null,
    aws: aws?.match(/aws-cli\/(\S+)/)?.[1] || null,
    awsProfiles: (profiles || '').split('\n').filter(Boolean),
    canRunService: platform === 'darwin' || !!userManager?.includes('='), // stand-ins for systemctl in dev containers print a notice instead
  };
}

/** The ways to run pi-c2 here, the best one first in `recommended`, and why. */
export function recommend(c) {
  const ways = ['manual'];
  if (c.canRunService) ways.push('service');
  // Docker on macOS and Windows runs in a hidden virtual machine: no Keychain, and it can't see network card addresses.
  if (c.platform === 'linux' && c.docker && !c.isWsl) ways.push('docker');
  const notes = [];
  if (c.memoryMb < 900) notes.push(`This computer has ${c.memoryMb} MB of memory. That is enough for a few machines, but a computer with 1 GB or more is more comfortable.`);
  if (c.isEc2) notes.push("This is an EC2 instance, so it can't reach machines on your home network unless you connect them with a VPN such as Tailscale.");
  if (c.inContainer) notes.push('This is a container: settings are lost with it unless its home folder is kept, and a scan sees the container network.');

  if (!c.canRunService) return { ways, recommended: 'manual', why: "This system can't start it by itself.", notes };
  if (c.isWsl || c.inContainer || c.isLaptop || !(c.headless || c.overSsh)) {
    const why = c.inContainer ? 'A container usually stops when you leave it.' : c.isLaptop
      ? 'This is a laptop, and it sleeps. Your macros and tmux sessions run on the Pis, so they continue without pi-c2.'
      : 'This is your own computer. Your macros and tmux sessions run on the Pis, so they continue without pi-c2.';
    return { ways, recommended: 'manual', why, notes };
  }
  return { ways, recommended: 'service', why: `This looks like ${c.isPi ? 'a Pi' : 'a server'} without a screen of its own, so it is probably always on.`, notes };
}
