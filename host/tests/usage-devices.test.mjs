// Device usage attribution (belimked fork): ledger agentId, send records, summary, proxy body observation and routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import http from 'node:http';
import { recordUsage } from '../runtime/usage-ledger.mjs';
import { deviceUsage, recordDeviceSend, ATTRIBUTION_WINDOW_MS } from '../runtime/usage-devices.mjs';
import { proxyHttp } from '../server/proxy.mjs';

const temp = fileURLToPath(new URL('../../.tmp/', import.meta.url));
async function scratch(t, prefix) {
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const at = value => new Date(value);
const phone = { id: 'phone', name: 'Old phone name', platform: 'ios' }, mac = { id: 'mac', name: 'Laptop', platform: 'desktop' };
function ledger(dir) {
  const send = (device, agentId, time) => recordDeviceSend(dir, device, agentId, at(time));
  const use = (agentId, time, { kind = 'chat', model = 'm1', input = 10, output = 3, cached = 0 } = {}) =>
    recordUsage(join(dir, 'usage'), { agentId, at: at(time), kind, model, raw: { input_tokens: input, output_tokens: output,
      prompt_tokens_details: { cached_tokens: cached } } });
  return { send, use };
}
const byKey = result => Object.fromEntries(result.devices.map(row => [row.kind === 'device' ? row.deviceId : row.kind, row]));

test('usage rows carry an optional agentId', async t => {
  const dir = await scratch(t, 'usage-ledger-');
  await recordUsage(dir, { raw: { input_tokens: 1 }, model: 'm', agentId: 'bot1', at: at('2026-04-02T00:00:00Z') });
  await recordUsage(dir, { raw: { input_tokens: 1 }, model: 'm', kind: 'test', at: at('2026-04-02T00:00:01Z') });
  const [first, second] = (await readFile(join(dir, '2026-04-02.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(first.agentId, 'bot1');
  assert.equal('agentId' in second, false);
});

test('send records hold only identities, are private, and skip invalid input', async t => {
  const dir = await scratch(t, 'usage-send-');
  assert.equal(await recordDeviceSend(dir, phone, 'bot1', at('2026-04-02T01:02:03Z')), true);
  for (const agentId of [undefined, '', 7, 'x'.repeat(257)]) assert.equal(await recordDeviceSend(dir, phone, agentId), false);
  assert.equal(await recordDeviceSend(dir, {}, 'bot1'), false);
  const file = join(dir, 'usage-attribution', '2026-04-02.jsonl');
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { at: '2026-04-02T01:02:03.000Z', deviceId: 'phone', deviceName: 'Old phone name', platform: 'ios', agentId: 'bot1' });
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 'usage-attribution'))).mode & 0o777, 0o700);
  }
});

test('usage goes to the latest send by the same Bot within six hours', async t => {
  const dir = await scratch(t, 'usage-attr-'), { send, use } = ledger(dir);
  await send(phone, 'bot1', '2026-04-02T00:00:00Z');
  await send(mac, 'bot2', '2026-04-02T00:30:00Z');
  await use('bot1', '2026-04-02T00:10:00Z', { input: 100, output: 20, cached: 40 }); // phone
  await use('bot2', '2026-04-02T00:40:00Z', { model: 'm2' });                      // mac: other Bot, other device
  await send(mac, 'bot1', '2026-04-02T01:00:00Z');
  await use('bot1', '2026-04-02T01:00:00Z');                                       // mac: same instant counts
  await use('bot1', '2026-04-02T00:59:59Z');                                       // still phone: the mac send is later
  await use('bot2', `2026-04-02T06:30:00Z`);                                       // mac: exactly six hours
  await use('bot2', '2026-04-02T06:30:00.001Z');                                   // unattributed: just past the window
  await use(undefined, '2026-04-02T02:00:00Z');                                    // old row / automation
  await use('bot3', '2026-04-02T02:00:00Z');                                       // Bot nobody sent to
  await use('bot1', '2026-04-02T02:00:00Z', { kind: 'test' });                     // test always goes to "test"
  const result = await deviceUsage(dir, { now: at('2026-04-02T08:00:00Z'),
    device: id => id === 'mac' ? { name: 'Renamed Mac', platform: 'desktop' } : null });
  const rows = byKey(result);
  assert.equal(ATTRIBUTION_WINDOW_MS, 6 * 3600_000);
  assert.deepEqual(Object.keys(rows).sort(), ['mac', 'phone', 'test', 'unattributed']);
  assert.deepEqual([rows.phone.requests, rows.phone.input, rows.phone.cached, rows.phone.output, rows.phone.total], [2, 110, 40, 23, 133]);
  assert.deepEqual([rows.phone.deviceName, rows.phone.platform, rows.phone.revoked], ['Old phone name', 'ios', true]);
  assert.deepEqual([rows.mac.requests, rows.mac.deviceName, rows.mac.revoked], [3, 'Renamed Mac', false]);
  assert.deepEqual(rows.mac.breakdown.map(part => [part.agentId, part.model, part.requests]).sort(),
    [['bot1', 'm1', 1], ['bot2', 'm1', 1], ['bot2', 'm2', 1]]);
  assert.equal(rows.unattributed.requests, 3);
  assert.deepEqual(rows.unattributed.breakdown.map(part => part.agentId).sort(), ['bot2', 'bot3', null]);
  assert.deepEqual([rows.test.requests, rows.test.deviceId, rows.test.deviceName], [1, null, '']);
  assert.equal(result.totals.requests, 9);
  assert.equal(result.devices.reduce((sum, row) => sum + row.total, 0), result.totals.total);
});

test('attribution crosses UTC file days; ranges follow the requested time zone', async t => {
  const dir = await scratch(t, 'usage-zone-'), { send, use } = ledger(dir);
  await send(phone, 'bot1', '2026-04-01T23:00:00Z');
  await use('bot1', '2026-04-02T01:00:00Z');          // file 04-02, send in file 04-01
  await use('bot1', '2026-04-01T23:30:00Z');          // 04-01 in UTC, 04-02 07:30 in Shanghai
  const now = at('2026-04-02T08:00:00Z');
  assert.equal(byKey(await deviceUsage(dir, { now })).phone.requests, 1);
  const shanghai = await deviceUsage(dir, { now, timeZone: 'Asia/Shanghai' });
  assert.deepEqual([shanghai.from, shanghai.to, byKey(shanghai).phone.requests], ['2026-04-02', '2026-04-02', 2]);
  // 08:00Z is 01:00 on 04-02 in Los Angeles; both rows were still on 04-01 there.
  assert.deepEqual((await deviceUsage(dir, { now, timeZone: 'America/Los_Angeles' })).devices, []);
  assert.equal(byKey(await deviceUsage(dir, { now, timeZone: 'America/Los_Angeles', range: '7d' })).phone.requests, 2);
});

test('7d and 30d ranges include whole local days and nothing older', async t => {
  const dir = await scratch(t, 'usage-range-'), { use } = ledger(dir);
  for (const day of ['2026-04-02', '2026-03-27', '2026-03-26', '2026-03-04', '2026-03-03']) await use('bot1', `${day}T12:00:00Z`);
  const now = at('2026-04-02T13:00:00Z'), total = async range => (await deviceUsage(dir, { now, range })).totals.requests;
  assert.deepEqual([await total('today'), await total('7d'), await total('30d')], [1, 2, 4]);
  assert.deepEqual(await deviceUsage(dir, { now, range: '7d' }).then(result => [result.from, result.to]), ['2026-03-27', '2026-04-02']);
});

test('malformed lines, duplicate ids and bad parameters', async t => {
  const dir = await scratch(t, 'usage-bad-'), { send, use } = ledger(dir);
  await send(phone, 'bot1', '2026-04-02T00:00:00Z');
  await use('bot1', '2026-04-02T00:01:00Z');
  const file = join(dir, 'usage', '2026-04-02.jsonl'), line = (await readFile(file, 'utf8')).trim();
  await appendFile(file, `${line}\n{"broken\n\n{"at":"nope"}\n`);
  await appendFile(join(dir, 'usage-attribution', '2026-04-02.jsonl'), '{"at":"2026-04-02T00:00:30Z","agentId":"bot1"}\n{"partial');
  const rows = byKey(await deviceUsage(dir, { now: at('2026-04-02T08:00:00Z') }));
  assert.deepEqual(Object.keys(rows), ['phone']);
  assert.equal(rows.phone.requests, 1);
  await assert.rejects(deviceUsage(dir, { range: 'bad' }), RangeError);
  await assert.rejects(deviceUsage(dir, { timeZone: 'Not/AZone' }), RangeError);
  assert.deepEqual((await deviceUsage(join(dir, 'missing'))).devices, []);
});

test('the summary scales with sorted sends instead of scanning them per row', async t => {
  const dir = await scratch(t, 'usage-scale-');
  const sends = [], usage = [], start = Date.parse('2026-04-02T00:00:00Z');
  for (let index = 0; index < 20000; index++) {
    const time = new Date(start + index * 1000).toISOString();
    sends.push(JSON.stringify({ at: time, deviceId: `d${index % 7}`, deviceName: 'D', platform: 'ios', agentId: `bot${index % 5}` }));
    usage.push(JSON.stringify({ id: `u${index}`, at: time, kind: 'chat', model: 'm', agentId: `bot${index % 5}`, input: 1, output: 1, total: 2, cached: 0, reasoning: 0 }));
  }
  await mkdir(join(dir, 'usage-attribution')); await mkdir(join(dir, 'usage'));
  await writeFile(join(dir, 'usage-attribution', '2026-04-02.jsonl'), sends.join('\n') + '\n');
  await writeFile(join(dir, 'usage', '2026-04-02.jsonl'), usage.join('\n') + '\n');
  const began = performance.now(), result = await deviceUsage(dir, { now: at('2026-04-02T23:00:00Z') });
  assert.equal(result.totals.requests, 20000);
  assert.equal(result.devices.find(row => row.kind === 'unattributed'), undefined);
  assert.ok(performance.now() - began < 5000, 'summary of 20k rows stays fast');
});

test('proxy observes the request body while streaming it unchanged; responses still stream', async t => {
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const upstream = http.createServer(async (request, response) => {
    if (request.url === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: first\n\n');
      return; // Held open: the client must see the first event before the end.
    }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ body: Buffer.concat(chunks).toString(), length: request.headers['content-length'] ?? null,
      chunked: request.headers['transfer-encoding'] ?? null }));
  });
  await listen(upstream);
  const target = new URL(`http://127.0.0.1:${upstream.address().port}`), seen = [];
  const proxy = http.createServer((request, response) => proxyHttp(request, response, { target, path: request.url,
    ...(request.url === '/plain' || request.url === '/events' ? {} : { requestBodyLimit: 16, onRequestBody: body => {
      seen.push(body?.toString() ?? null);
      if (request.url === '/throws') throw new Error('observer failure');
    } }) }));
  await listen(proxy);
  t.after(async () => { proxy.closeAllConnections(); upstream.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve)); await new Promise(resolve => upstream.close(resolve)); });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const post = async (path, body) => { const response = await fetch(origin + path, { method: 'POST', body, duplex: 'half' }); return [response.status, await response.json()]; };

  assert.deepEqual(await post('/observe', '{"agentId":"a"}'), [201, { body: '{"agentId":"a"}', length: '15', chunked: null }]);
  const large = 'x'.repeat(40);
  assert.deepEqual(await post('/observe', large), [201, { body: large, length: '40', chunked: null }]);
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('ab')); controller.enqueue(new TextEncoder().encode('cd')); controller.close(); } });
  assert.deepEqual(await post('/observe', stream), [201, { body: 'abcd', length: null, chunked: 'chunked' }]);
  assert.deepEqual(await post('/throws', 'ok'), [201, { body: 'ok', length: '2', chunked: null }]);
  assert.deepEqual(await post('/plain', 'other'), [201, { body: 'other', length: '5', chunked: null }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['{"agentId":"a"}', null, 'abcd', 'ok']);

  const controller = new AbortController(), events = await fetch(origin + '/events', { signal: controller.signal });
  const reader = events.body.getReader(), first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'data: first\n\n');
  controller.abort();
});

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));
test('Host routes: device sends are attributed and the admin summary is protected', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await scratch(t, 'usage-host-'), calls = [];
  const core = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({ url: request.url, body });
    const reply = { '/api/listAgents': [{ id: 'bot1', name: 'Bot one' }], '/api/promptAcceptanceStatus': { outcome: 'not-found' },
      '/api/sendPrompt': { accepted: true } }[request.url] ?? null;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply));
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: `http://127.0.0.1:${core.address().port}`, internalToken: 'a'.repeat(40) });
  await host.start(0, '127.0.0.1', 0);
  t.after(async () => { await host.close(); await new Promise(resolve => core.close(resolve)); });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const summary = (query = '', cookie) => fetch(`${origin}/admin/api/usage/devices${query}`, { headers: cookie ? { cookie } : {} });

  assert.equal((await summary()).status, 401);
  const admin = `grokbot_admin=${await host.auth.setup(host.auth.setupKey, 'demo-admin-password')}`;
  for (const query of ['?range=1y', '?range=today&timeZone=Not/AZone', `?timeZone=${'x'.repeat(80)}`])
    assert.equal((await summary(query, admin)).status, 400, query);
  assert.equal((await summary('?range=30d&timeZone=Asia%2FShanghai', admin)).status, 200);

  const desktop = await host.auth.pair({ pairingKey: (await host.auth.createPairing()).pairingKey, deviceName: 'Demo Mac', platform: 'desktop' });
  const phoneDevice = await host.auth.pair({ pairingKey: (await host.auth.createPairing()).pairingKey, deviceName: 'Demo iPhone', platform: 'ios' });
  const headers = token => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });
  const prompt = JSON.stringify({ agentId: 'bot1', prompt: 'secret words', clientNonce: 'n1' });
  const sent = await fetch(`${origin}/api/sendPrompt`, { method: 'POST', headers: headers(desktop.token), body: prompt });
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), { accepted: true });
  assert.equal(calls.find(call => call.url === '/api/sendPrompt').body, prompt, 'the Host receives the exact body');

  const intent = await fetch(`${origin}/local/app-intents/SendGrokBotUserMessage`, { method: 'POST', headers: headers(phoneDevice.token),
    body: JSON.stringify({ agentId: 'bot1', messageId: 'm1', text: 'more secret words' }) });
  assert.equal(intent.status, 200);
  assert.equal((await intent.json()).dispatched, true);

  const file = join(dir, 'usage-attribution', `${new Date().toISOString().slice(0, 10)}.jsonl`);
  let records = [];
  for (let attempt = 0; attempt < 50 && records.length < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    records = (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  assert.deepEqual(records.map(row => [row.deviceName, row.platform, row.agentId]).sort(),
    [['Demo Mac', 'desktop', 'bot1'], ['Demo iPhone', 'ios', 'bot1']].sort());
  assert.doesNotMatch(await readFile(file, 'utf8'), /secret/);
  assert.deepEqual(Object.keys(records[0]).sort(), ['agentId', 'at', 'deviceId', 'deviceName', 'platform']);

  const latest = records.reduce((a, b) => Date.parse(a.at) >= Date.parse(b.at) ? a : b);
  await recordUsage(join(dir, 'usage'), { agentId: 'bot1', model: 'm', raw: { input_tokens: 5, output_tokens: 2 } });
  const result = await (await summary('?range=today&timeZone=UTC', admin)).json();
  assert.deepEqual(result.devices.map(row => [row.deviceId, row.deviceName, row.requests, row.total, row.revoked]),
    [[latest.deviceId, latest.deviceName, 1, 7, false]]);

  // A failed attribution write never affects sending.
  await rm(join(dir, 'usage-attribution'), { recursive: true, force: true });
  await writeFile(join(dir, 'usage-attribution'), 'not a directory');
  const again = await fetch(`${origin}/api/sendPrompt`, { method: 'POST', headers: headers(desktop.token), body: prompt });
  assert.deepEqual([again.status, await again.json()], [200, { accepted: true }]);
});
