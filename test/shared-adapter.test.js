'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { hap, entry } = require('./homebridge');
const { fakeRadio } = require('./helpers');
const { createPlatform } = require('../lib/platform');
const { Transport } = require('../lib/transport');
const { decodeManual } = require('../lib/protocol');
const { schema, layout } = require('../config.schema.json');
const fans = ['Bedroom', 'Bathroom'].map((name, i) => ({
  name, mac: '58:2b:db:11:22:3' + (3 + i), pin: '00123456'
}));
let homebridge;
test.before(async () => {
  const { PlatformAccessory } = await import(pathToFileURL(path.join(path.dirname(entry), 'platformAccessory.js')));
  homebridge = { hap, platformAccessory: PlatformAccessory };
});

function setup(t, config, cached = [], factory = createPlatform) {
  const devices = config.fans.map(fan => {
    const r = fakeRadio();
    r.peripheral.address = fan.mac;
    return r;
  });
  const noble = devices[0].noble;
  noble.startScanning = (_, __, done) => {
    done();
    for (const d of devices) if (!d.offline) noble.emit('discover', d.peripheral);
  };
  const transport = new Transport(noble, 60, 0);
  const added = [];
  const api = Object.assign(new EventEmitter(), {
    registerPlatformAccessories(plugin, name, list) {
      for (const a of list) {
        a._associatedPlugin = plugin;
        a._associatedPlatform = name;
      }
      added.push(...list);
    },
    updatePlatformAccessories() {}
  });
  const Platform = factory(homebridge, { noble, transport });
  const platform = new Platform({info() {}, warn() {}, error: assert.fail}, config, api);
  t.after(() => platform.shutdown());
  for (const accessory of cached) platform.configureAccessory(accessory);
  api.emit('didFinishLaunching');
  for (const h of platform.handlers) clearTimeout(h.pollTimer);
  return { platform, added, devices, handlers: platform.handlers };
}

test('one shared adapter releases the queue when a fan is missing and keeps writes separate', async t => {
  const { devices, handlers: [a,b] } = setup(t, { fans });
  await Promise.all([a.poll(), b.poll()]);
  devices[0].offline = true;
  const pending = a.poll();
  await b.boostService.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
  await pending;
  assert.equal(decodeManual(devices[1].values.manual).state, 'boost');
  assert.equal(devices[0].writes.filter(w => w.name !== 'auth').length, 0);
  assert.equal(b.fault, false);
  devices[0].offline = false;
  await Promise.all([a.poll(), b.poll()]);
  assert.equal(a.last.manual.state, 'automatic');
  assert.equal(b.last.manual.state, 'boost');
  assert.equal(devices[1].writes.filter(w => w.name === 'manual').length, 1);
});

test('the restart check is visible, optional and scoped to each enabled fan', t => {
  assert.ok(JSON.stringify(layout).includes('"fans[].recheckCO2OnRestart"'));
  assert.equal(schema.properties.fans.items.properties.recheckCO2OnRestart.default, false);
  const selected = [{...fans[0], recheckCO2OnRestart:true}, fans[1]];
  const {handlers:[a,b]} = setup(t, {fans:selected});
  assert.ok(a.recheckService);
  assert.equal(b.recheckService, undefined);
  const {handlers:[disabled]} = setup(t, {fans:selected, co2ClearEnabled:false});
  assert.equal(disabled.recheckService, undefined);
  assert.equal(disabled.co2ClearService, null);
});

test('upgrade reuses cached services without replaying an undated manual command', async t => {
  const config = { fans:[fans[0]], showPauseSwitch:true };
  // Release checks also run against the previous published package.
  const previous = process.env.SVARA_PREVIOUS_PACKAGE
    ? require(path.join(process.env.SVARA_PREVIOUS_PACKAGE, 'lib/platform.js')).createPlatform
    : createPlatform;
  const old = setup(t, config, [], previous);
  const [original] = old.added;
  const identities = a => a.services.map(s => [s.UUID, s.subtype]);
  const expected = identities(original);
  original.context.pendingManual = {kind:'boost', on:true, attempted:false};
  old.platform.shutdown();
  const Accessory = homebridge.platformAccessory;
  const cached = Accessory.deserialize(JSON.parse(JSON.stringify(Accessory.serialize(original))));
  const {handlers:[h], devices:[r], added} = setup(t, config, [cached]);
  assert.equal(added.length, 0);
  assert.equal(h.accessory.UUID, original.UUID);
  assert.deepEqual(identities(cached), expected);
  assert.equal(h.intent, null);
  assert.equal(cached.context.pendingManual, undefined);
  await h.poll();
  assert.equal(h.fault, false);
  assert.equal(r.writes.filter(w => w.name !== 'auth').length, 0);
});
