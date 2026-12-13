import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type { MobileAddress, MobileTransport } from '../../shared/types';

const execFileAsync = promisify(execFile);

/**
 * Where a phone can reach this desktop, for the pairing QR code, Settings → Mobile and Bonjour:
 * the Tailscale MagicDNS name, then the Tailscale IP. Home-network (LAN) addresses are not
 * offered: the phone API is plain HTTP, so it only serves Tailscale (WireGuard-encrypted) and
 * this computer itself (the Tailcat tunnel's local end). See isTailnetOrLoopbackPeer.
 */

/** Interfaces that never carry phone traffic (containers, VMs, VPN tunnels other than Tailscale). */
const IGNORED_IFACE =
  /^(docker|br-|veth|virbr|vboxnet|vmnet|lxc|lxd|cni|flannel|podman|kube|zt|wg|utun|tun|tap|awdl|llw|anpi|ap\d|bridge)/;

function isTailscaleIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

function isTailscaleIPv6(ip: string): boolean {
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

function isLoopbackAddress(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

/**
 * Classifies how an incoming mobile HTTP request reached this desktop:
 *   - Tailscale CGNAT (100.64.0.0/10) or fd7a:115c:a1e0::/48 -> 'tailscale'
 *   - Loopback (127.0.0.1 / ::1) -> 'tailcat' (local `tailcat serve` tunnel proxy)
 *   - Private RFC1918 LAN IP -> 'lan' (unless explicitly overridden)
 *   - Fallback -> header hint if valid, else 'tailcat'
 */
export function classifyRequestTransport(
  remoteAddress: string | undefined,
  headerTransport?: string | string[] | undefined
): MobileTransport {
  const raw = (remoteAddress || '').trim();
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  const rawHint = Array.isArray(headerTransport) ? headerTransport[0] : headerTransport;
  const hint =
    rawHint === 'tailscale' || rawHint === 'tailcat' || rawHint === 'lan' ? rawHint : undefined;

  if (ip && (isTailscaleIPv4(ip) || isTailscaleIPv6(ip))) return 'tailscale';
  if (ip && isLoopbackAddress(ip)) return hint ?? 'tailcat';
  if (ip && isPrivateIPv4(ip)) return 'lan';
  return hint ?? 'tailcat';
}

/**
 * True for a connection from a Tailscale address or from this computer (Tailcat's local proxy).
 * The phone API drops every other connection, so nothing is served unencrypted on the LAN.
 */
export function isTailnetOrLoopbackPeer(remoteAddress: string | undefined): boolean {
  const raw = (remoteAddress || '').trim();
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (!ip) return false;
  return isLoopbackAddress(ip) || isTailscaleIPv4(ip) || isTailscaleIPv6(ip);
}

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** LAN IPv4 addresses, home-network ranges and physical-looking interfaces first. */
export function lanAddresses(ifaces = os.networkInterfaces()): string[] {
  const found: Array<{ ip: string; score: number }> = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || IGNORED_IFACE.test(name) || /^tailscale/.test(name)) continue;
    for (const addr of list) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (isTailscaleIPv4(addr.address) || !isPrivateIPv4(addr.address)) continue;
      let score = 0;
      if (addr.address.startsWith('192.168.')) score += 2;
      else if (addr.address.startsWith('10.')) score += 1;
      if (/^(en|eth|wl|wlan)/.test(name)) score += 4;
      found.push({ ip: addr.address, score });
    }
  }
  return found.sort((a, b) => b.score - a.score).map((f) => f.ip);
}

interface TailscaleSelf {
  dnsName?: string;
  ipv4?: string;
}

async function tailscaleSelf(): Promise<TailscaleSelf> {
  const result: TailscaleSelf = {};
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try {
      const { stdout } = await execFileAsync(bin, ['status', '--json', '--self=true', '--peers=false'], {
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const self = (
        JSON.parse(stdout) as {
          Self?: {
            DNSName?: string;
            TailscaleIPs?: string[];
            Online?: boolean;
          };
        }
      ).Self;
      if (self?.DNSName) result.dnsName = self.DNSName.replace(/\.$/, '');
      result.ipv4 = self?.TailscaleIPs?.find((ip) => ip.includes('.'));
      break;
    } catch {
      // not installed or not running; try the next location
    }
  }
  if (!result.ipv4) {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      const hit = list?.find((a) => a.family === 'IPv4' && isTailscaleIPv4(a.address));
      if (hit && (name.startsWith('tailscale') || name.startsWith('utun'))) {
        result.ipv4 = hit.address;
        break;
      }
    }
  }
  return result;
}

export async function mobileAddresses(): Promise<MobileAddress[]> {
  const ts = await tailscaleSelf();
  const out: MobileAddress[] = [];
  if (ts.dnsName) out.push({ address: ts.dnsName, kind: 'tailscale-dns' });
  if (ts.ipv4) out.push({ address: ts.ipv4, kind: 'tailscale-ip' });
  return out;
}

/** The computer's friendly name: macOS ComputerName, Linux PRETTY_HOSTNAME, else the hostname. */
export async function defaultDesktopName(): Promise<string> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('scutil', ['--get', 'ComputerName'], { timeout: 1500 });
      if (stdout.trim()) return stdout.trim();
    } catch {
      // fall through
    }
  } else if (process.platform === 'linux') {
    try {
      const m = fs.readFileSync('/etc/machine-info', 'utf8').match(/^PRETTY_HOSTNAME=["']?(.+?)["']?$/m);
      if (m?.[1]?.trim()) return m[1].trim();
    } catch {
      // fall through
    }
  }
  return os.hostname().replace(/\.local$/, '') || 'Desktop';
}

export function buildPairingUrl(p: {
  name: string;
  hostId: string;
  port: number;
  code: string;
  hosts: string[];
  tailcatAddress?: string;
}): string {
  const enc = encodeURIComponent;
  const tcPart = p.tailcatAddress?.trim() ? `&tc=${enc(p.tailcatAddress.trim())}` : '';
  return (
    `superharness://pair?v=1&name=${enc(p.name)}&id=${enc(p.hostId)}&port=${p.port}` +
    `&code=${enc(p.code)}&hosts=${enc(p.hosts.join(','))}${tcPart}`
  );
}
