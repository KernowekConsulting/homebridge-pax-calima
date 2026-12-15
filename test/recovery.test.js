'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { RecoveryPolicy } = require('../lib/recovery');
const { Transport } = require('../lib/transport');
const { FanError } = require('../lib/protocol');
const { fakeRadio } = require('./helpers');
const mac = '58:2b:db:11:22:33', pin = '00123456';
const radioFailure = () => new FanError('FAN_NOT_FOUND');

test('stalled recovery requires both elapsed time and three failed attempts', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  p.failure(mac, new FanError('BLE_RECOVERY_REQUIRED'), true);
  now = 30000; assert.equal(p.reason(), null);
  p.failure(mac, new FanError('BLE_RECOVERY_REQUIRED'), true);
  p.failure(mac, new FanError('BLE_RECOVERY_REQUIRED'), true);
  assert.equal(p.reason(), 'stalled connection');
});
test('radio recovery requires six failures spanning two minutes without any healthy peer', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  for (let i = 0; i < 6; i++) p.failure(mac, radioFailure(), false);
  now = 119999; assert.equal(p.reason(), null);
  now = 120000; assert.equal(p.reason(), 'no successful fan readback');
  p.success('healthy-peer'); assert.equal(p.reason(), null);
  now += 119999; assert.equal(p.reason(), null);
  now++; assert.equal(p.reason(), 'no successful fan readback');
});
test('healthy peer success suppresses repeated resets for one powered-off fan', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  for (let i = 0; i < 120; i++) {
    now += 10000; p.failure(mac, radioFailure(), false);
    p.success('healthy-peer'); assert.equal(p.reason(), null);
  }
});
test('a previously reachable fan gets one recovery per scan outage while its peer still responds', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  const miss = () => { p.failure(mac, radioFailure(), false); p.success('healthy-peer'); now += 10000; };
  p.success(mac);
  for (let i = 0; i < 11; i++) { miss(); assert.equal(p.reason(), null); }
  miss(); assert.equal(p.reason(), 'previously reachable fan missing from scans');
  p.started();
  for (let i = 0; i < 120; i++) { miss(); assert.equal(p.reason(), null); }
  p.success(mac);
  for (let i = 0; i < 12; i++) miss();
  assert.equal(p.reason(), 'previously reachable fan missing from scans');
});
test('service discovery failures after restart trigger one recovery even with a responsive peer', () => {
  let now = 0;
  const policy = new RecoveryPolicy({ now: () => now });
  for (let outage = 0; outage < 2; outage++) {
    for (let i = 0; i < 7; i++) {
      if (i % 2) policy.failure(mac, radioFailure(), false, 'scan');
      else policy.failure(mac, new Error('disconnected'), false, 'discover-services');
      policy.success('healthy-peer');
      now += 20000;
    }
    assert.equal(policy.reason(), outage === 0 ? 'fan repeatedly failed service discovery' : null);
    if (outage === 0) { policy.started(); now += 300000; }
  }
});
test('authentication and control validation errors never trigger radio recovery', () => {
  for (const code of ['AUTH_REJECTED', 'INVALID_SPEED', 'COMMAND_SUPERSEDED', 'CONTROL_REQUIRES_MULTIMODE']) {
    let now = 0; const p = new RecoveryPolicy({ now: () => now });
    for (let i = 0; i < 20; i++) { p.failure(mac, new FanError(code), false); now += 30000; }
    assert.equal(p.reason(), null);
  }
});
test('a resolved connection clears a stale stalled-connection counter', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  for (let i = 0; i < 3; i++) p.failure(mac, new FanError('BLE_RECOVERY_REQUIRED'), true);
  now = 30000; p.failure(mac, new FanError('AUTH_REJECTED'), false);
  assert.equal(p.reason(), null);
});
test('cooldown, hourly cap and rolling-window expiry limit unsuccessful recoveries', () => {
  let now = 0; const p = new RecoveryPolicy({ now: () => now });
  function wedge() {
    for (let i = 0; i < 3; i++) p.failure(mac, new FanError('BLE_RECOVERY_REQUIRED'), true);
    now += 30000;
  }
  wedge(); assert.ok(p.reason()); p.started();
  wedge(); assert.equal(p.reason(), null);
  now = 330000; assert.ok(p.reason()); p.started();
  wedge(); now = 630000; assert.ok(p.reason()); p.started();
  wedge(); now = 930000; assert.equal(p.reason(), null);
  now = 3630000; assert.ok(p.reason());
});

function setup(options = {}) {
  let now = 0;
  const first = fakeRadio(), second = fakeRadio(), events = [], logs = [];
  first.noble.stop = () => events.push('old-stop');
  second.noble.stop = () => events.push('new-stop');
  const transport = new Transport(first.noble, 5, 0, {
    now: () => now, log: message => logs.push(message),
    createNoble: () => { events.push('factory'); return second.noble; }, ...options
  });
  return { first, second, events, logs, transport, setNow: value => { now = value; } };
}
async function wedge(s) {
  let resolve;
  s.first.peripheral.connectAsync = () => {
    s.first.peripheral.state = 'connecting';
    return new Promise(r => { resolve = r; });
  };
  await assert.rejects(s.transport.run(mac, pin, () => { throw Error('late action'); }), /BLE_TIMEOUT/);
  for (let i = 0; i < 3; i++) await assert.rejects(s.transport.run(mac, pin, () => {}), /BLE_RECOVERY_REQUIRED/);
  s.setNow(30000);
  return resolve;
}
test('a never-settling connection is recovered and queued work uses only the fresh radio', async () => {
  const s = setup(); const late = await wedge(s);
  let called = 0;
  await Promise.all([s.transport.run(mac, pin, async () => { called++; }), s.transport.run(mac, pin, async () => { called++; })]);
  assert.equal(called, 2); assert.deepEqual(s.events, ['old-stop', 'factory']);
  assert.equal(s.first.writes.length, 0);
  assert.equal(s.second.writes.length, 2); // authenticated sessions only
  // The retired promise must not clear a NEW in-progress connection or issue a
  // disconnect against a reused controller handle after the backend reset.
  s.transport.connecting = true;
  s.first.peripheral.state = 'connected'; late(); await new Promise(r => setImmediate(r));
  assert.equal(s.transport.connecting, true);
  assert.equal(s.first.events.filter(x => x === 'disconnect').length, 1); // original timeout cleanup
  assert.ok(!JSON.stringify(s.logs).includes(mac)); assert.ok(!JSON.stringify(s.logs).includes(pin));
  s.transport.close();
});
test('a failed or never-completing backend stop never starts a second radio', async () => {
  for (const stop of [() => { throw Error('backend secret'); }, () => new Promise(() => {})]) {
    const s = setup({ readyMs: 5 }); await wedge(s);
    s.first.noble.stop = stop;
    await assert.rejects(s.transport.run(mac, pin, () => {}), /BLE_RECOVERY_REQUIRED/);
    assert.ok(!s.events.includes('factory')); assert.equal(s.second.writes.length, 0);
    assert.ok(!JSON.stringify(s.logs).includes('backend secret')); s.transport.close();
  }
});
test('readiness timeout remains faulted and cannot write to a newly created radio', async () => {
  const s = setup({ readyMs: 5 }); await wedge(s); s.second.noble.state = 'unknown';
  await assert.rejects(s.transport.run(mac, pin, () => {}), /BLE_RECOVERY_REQUIRED/);
  assert.equal(s.second.writes.length, 0); assert.equal(s.transport.connecting, true);
  assert.equal(s.second.noble.listenerCount('stateChange'), 1); // platform forwarding only
  assert.equal(s.second.noble.listenerCount('error'), 1);
  s.transport.close(); assert.equal(s.second.noble.listenerCount('stateChange'), 0);
  assert.equal(s.second.noble.listenerCount('error'), 0);
});
test('shutdown during readiness cancels waiting, stops the fresh radio and never executes queued actions', async () => {
  const s = setup({ readyMs: 100 }); await wedge(s); s.second.noble.state = 'unknown';
  let called = false;
  const result = assert.rejects(s.transport.run(mac, pin, () => { called = true; }), /BLE_UNAVAILABLE/);
  await new Promise(r => setImmediate(r)); s.transport.close(); await result;
  assert.equal(called, false); assert.ok(s.events.includes('new-stop'));
  assert.equal(s.second.noble.listenerCount('stateChange'), 0);
});
test('factory failure after retiring the old backend can retry without stopping it twice', async () => {
  const s = setup(); await wedge(s);
  const factory = s.transport.createNoble;
  s.transport.createNoble = () => { throw Error('factory unavailable'); };
  await assert.rejects(s.transport.run(mac, pin, () => {}), /BLE_RECOVERY_REQUIRED/);
  for (let i = 0; i < 3; i++) await assert.rejects(s.transport.run(mac, pin, () => {}));
  s.setNow(330000); s.transport.createNoble = factory;
  await s.transport.run(mac, pin, () => {});
  assert.equal(s.events.filter(e => e === 'old-stop').length, 1); s.transport.close();
});
test('fresh readiness and error events reach the original platform event source without leaking backend messages', async () => {
  const s = setup(); await wedge(s); const states = [], errors = [];
  s.first.noble.on('stateChange', state => states.push(state));
  s.first.noble.on('error', error => errors.push(error));
  s.second.noble.state = 'unknown';
  const job = s.transport.run(mac, pin, () => {});
  await new Promise(r => setImmediate(r));
  s.second.noble.state = 'poweredOn'; s.second.noble.emit('stateChange', 'poweredOn'); await job;
  s.second.noble.emit('error', Error('private backend message'));
  assert.deepEqual(states, ['poweredOn']); assert.equal(errors[0].message, 'BLUETOOTH_ERROR');
  assert.equal(s.second.noble.listenerCount('stateChange'), 1); s.transport.close();
});
