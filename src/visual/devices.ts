/** Phase 4: built-in device profiles (Chrome emulation). Allow-list only: no free-form user agents or sizes. */
export interface DeviceProfile { id: string; label: string; width: number; height: number; dpr: number; mobile: boolean; touch: boolean; ua: string; }
export type Orientation = 'portrait' | 'landscape';
export interface DeviceTarget extends DeviceProfile { orientation: Orientation; name: string; }   // name: "pixel-8-landscape" (baseline key part)

const IOS = (v: string) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${v} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1`;
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DROID = (m: string) => `Mozilla/5.0 (Linux; Android 14; ${m}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36`;

export const DEVICES: readonly DeviceProfile[] = Object.freeze([
  { id: 'iphone-se', label: 'iPhone SE', width: 375, height: 667, dpr: 2, mobile: true, touch: true, ua: IOS('17_0') },
  { id: 'iphone-14', label: 'iPhone 14', width: 390, height: 844, dpr: 3, mobile: true, touch: true, ua: IOS('17_0') },
  { id: 'iphone-15-pro-max', label: 'iPhone 15 Pro Max', width: 430, height: 932, dpr: 3, mobile: true, touch: true, ua: IOS('17_0') },
  { id: 'pixel-7', label: 'Pixel 7', width: 412, height: 915, dpr: 2.625, mobile: true, touch: true, ua: DROID('Pixel 7') },
  { id: 'pixel-8', label: 'Pixel 8', width: 412, height: 915, dpr: 2.625, mobile: true, touch: true, ua: DROID('Pixel 8') },
  { id: 'galaxy-s23', label: 'Galaxy S23', width: 360, height: 780, dpr: 3, mobile: true, touch: true, ua: DROID('SM-S911B') },
  { id: 'ipad', label: 'iPad (10th gen)', width: 820, height: 1180, dpr: 2, mobile: true, touch: true, ua: IPAD },
  { id: 'ipad-pro', label: 'iPad Pro 12.9"', width: 1024, height: 1366, dpr: 2, mobile: true, touch: true, ua: IPAD },
].map(d => Object.freeze(d)));

export const DEVICE_LIMITS = { maxDevices: 6, maxTargets: 12 };
const byId = new Map(DEVICES.map(d => [d.id, d]));

export interface DeviceChoice { id: string; orientations?: Orientation[]; }

/** Validates a project's device choice. Unknown ids / orientations are errors (not silently dropped). */
export function resolveDevices(input: unknown): DeviceTarget[] {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new Error('devices must be a list');
  if (input.length > DEVICE_LIMITS.maxDevices) throw new Error(`at most ${DEVICE_LIMITS.maxDevices} devices`);
  const out: DeviceTarget[] = []; const seen = new Set<string>();
  for (const c of input as any[]) {
    const p = typeof c?.id === 'string' ? byId.get(c.id) : undefined;
    if (!p) throw new Error(`unknown device: ${String(c?.id).slice(0, 40)}`);
    const os: unknown[] = c.orientations ?? ['portrait'];
    if (!Array.isArray(os) || !os.length) throw new Error('orientations must be a non-empty list');
    for (const o of os) {
      if (o !== 'portrait' && o !== 'landscape') throw new Error(`bad orientation: ${String(o).slice(0, 20)}`);
      const name = `${p.id}-${o}`; if (seen.has(name)) continue; seen.add(name);
      const [width, height] = o === 'portrait' ? [p.width, p.height] : [p.height, p.width];
      out.push({ ...p, width, height, orientation: o, name });
    }
  }
  if (out.length > DEVICE_LIMITS.maxTargets) throw new Error(`at most ${DEVICE_LIMITS.maxTargets} device/orientation combinations`);
  return out;
}

export const listDevices = () => DEVICES.map(({ id, label, width, height, dpr }) => ({ id, label, width, height, dpr }));
