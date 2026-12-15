'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LinuxLinkRecovery } = require('../lib/linux-link');
const mac = '58:2b:db:11:22:33';
for (const scenario of ['lingering', 'reused handle', 'closed', 'other fan', 'successful poll']) {
  test('dedicated Linux controller recovery: ' + scenario, async () => {
    let now = 0, ino = 100, target = mac;
    const releases = [];
    const run = async (file, args) => {
      if (file.endsWith('/btmgmt')) releases.push(args);
      return { stdout: ' < LE ' + target.toUpperCase() + ' handle 16 state 1 lm CENTRAL\n' };
    };
    const recovery = new LinuxLinkRecovery('2', run, async path => {
      assert.equal(path, '/sys/class/bluetooth/hci2:16');
      return { ino };
    }, () => now);
    const miss = () => recovery.failed(mac, 'FAN_NOT_FOUND', 'scan', () => scenario !== 'closed');
    await recovery.failed(mac, 'BLE_OPERATION_FAILED', 'discover-services', () => true);
    now = 10000; await miss();
    assert.equal(releases.length, 0);
    if (scenario === 'reused handle') ino++;
    if (scenario === 'other fan') target = '58:2b:db:33:22:11';
    if (scenario === 'successful poll') recovery.links.delete(mac);
    now = 30000; await miss(); await miss();
    assert.deepEqual(releases, scenario === 'lingering' ? [['-i', 'hci2', 'disconnect', '-t', '1', mac]] : []);
  });
}
