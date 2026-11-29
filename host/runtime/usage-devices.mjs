import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Device attribution for the usage ledger (belimked fork). The admin server records which paired
// device sent a prompt to which Bot; usage rows are later matched to the latest such send.
export const ATTRIBUTION_WINDOW_MS = 6 * 3600_000;
export const DEVICE_USAGE_RANGES = Object.freeze({ today: 1, '7d': 7, '30d': 30 });
const DAY_MS = 86_400_000;
const METRICS = ['input', 'cached', 'output', 'reasoning', 'total'];
const counts = () => ({ requests: 0, ...Object.fromEntries(METRICS.map(key => [key, 0])) });
const validAgentId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

/** Append one send record; only identities and the time are stored, never message content. */
export async function recordDeviceSend(dataDir, device, agentId, at = new Date()) {
  if (!dataDir || !validAgentId(agentId) || typeof device?.id !== 'string' || !device.id) return false;
  const directory = join(dataDir, 'usage-attribution'), timestamp = at.toISOString();
  const entry = { at: timestamp, deviceId: device.id, deviceName: typeof device.name === 'string' ? device.name : '',
    platform: typeof device.platform === 'string' ? device.platform : '', agentId };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await appendFile(join(directory, `${timestamp.slice(0, 10)}.jsonl`), JSON.stringify(entry) + '\n', { mode: 0o600 });
  return true;
}

export function validTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 64) return false;
  try { new Intl.DateTimeFormat('en-CA', { timeZone }).format(); return true; } catch { return false; }
}

const shiftDay = (day, offset) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);

/** Read UTC-named JSONL files for the inclusive day span; malformed or partial lines are skipped. */
async function readDays(directory, firstDay, lastDay) {
  const rows = [];
  for (let day = firstDay; day <= lastDay; day = shiftDay(day, 1)) {
    const text = await readFile(join(directory, `${day}.jsonl`), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''; throw error;
    });
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      const time = Date.parse(row?.at);
      if (Number.isFinite(time)) rows.push({ row, time });
    }
  }
  return rows;
}

/** Index of the last element with time <= target in an ascending list, or -1. */
function lastAtOrBefore(list, target) {
  let low = 0, high = list.length - 1, found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (list[middle].time <= target) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  return found;
}

function add(target, row) {
  target.requests++;
  for (const key of METRICS) target[key] += Number.isSafeInteger(row[key]) && row[key] >= 0 ? row[key] : 0;
}

/**
 * Usage per device for today / 7d / 30d in the given time zone. kind=test rows go to "test";
 * rows without an agentId or without a send by the same Bot within ATTRIBUTION_WINDOW_MS before
 * them go to "unattributed". `device(id)` returns the current (non-revoked) device or null.
 */
export async function deviceUsage(dataDir, { range = 'today', timeZone = 'UTC', now = new Date(), device = () => null } = {}) {
  if (!Object.hasOwn(DEVICE_USAGE_RANGES, range)) throw new RangeError('Invalid range');
  if (!validTimeZone(timeZone)) throw new RangeError('Invalid time zone');
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const to = format.format(now), from = shiftDay(to, 1 - DEVICE_USAGE_RANGES[range]);
  // UTC file names differ from local days by at most ±14 hours; sends also reach 6 hours back.
  const usageRows = await readDays(join(dataDir, 'usage'), shiftDay(from, -1), shiftDay(to, 1));
  const sendRows = await readDays(join(dataDir, 'usage-attribution'), shiftDay(from, -2), shiftDay(to, 1));

  const sends = new Map();
  for (const { row, time } of sendRows) {
    if (!validAgentId(row.agentId) || typeof row.deviceId !== 'string' || !row.deviceId) continue;
    if (!sends.has(row.agentId)) sends.set(row.agentId, []);
    sends.get(row.agentId).push({ time, deviceId: row.deviceId, deviceName: row.deviceName, platform: row.platform });
  }
  for (const list of sends.values()) list.sort((a, b) => a.time - b.time);

  const groups = new Map(), seen = new Set(), totals = counts();
  for (const { row, time } of usageRows) {
    if (row.id) { if (seen.has(row.id)) continue; seen.add(row.id); }
    const day = format.format(new Date(time));
    if (day < from || day > to) continue;
    const agentId = validAgentId(row.agentId) ? row.agentId : null;
    let send = null;
    if (row.kind !== 'test' && agentId && sends.has(agentId)) {
      const list = sends.get(agentId), index = lastAtOrBefore(list, time);
      if (index >= 0 && time - list[index].time <= ATTRIBUTION_WINDOW_MS) send = list[index];
    }
    const kind = row.kind === 'test' ? 'test' : send ? 'device' : 'unattributed';
    const key = kind === 'device' ? `device:${send.deviceId}` : kind;
    let group = groups.get(key);
    if (!group) groups.set(key, group = { kind, deviceId: send?.deviceId ?? null, latest: null, ...counts(), breakdown: new Map() });
    if (send && (!group.latest || send.time >= group.latest.time)) group.latest = send;
    add(group, row); add(totals, row);
    const model = typeof row.model === 'string' && row.model ? row.model : null, detailKey = JSON.stringify([agentId, model]);
    if (!group.breakdown.has(detailKey)) group.breakdown.set(detailKey, { agentId, model, ...counts() });
    add(group.breakdown.get(detailKey), row);
  }

  const byTotal = (a, b) => b.total - a.total || b.requests - a.requests;
  const devices = [...groups.values()].map(({ latest, breakdown, ...group }) => {
    const current = group.kind === 'device' ? device(group.deviceId) : null;
    return { ...group,
      deviceName: group.kind === 'device' ? current?.name ?? latest?.deviceName ?? '' : '',
      platform: group.kind === 'device' ? current?.platform ?? latest?.platform ?? '' : '',
      revoked: group.kind === 'device' && !current,
      breakdown: [...breakdown.values()].sort(byTotal) };
  }).sort(byTotal);
  return { range, timeZone, from, to, windowHours: ATTRIBUTION_WINDOW_MS / 3600_000, totals, devices };
}
