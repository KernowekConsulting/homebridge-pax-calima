'use strict';

const { UUID, normalise, FanError, check, encodePin, confirmAuth, publicError } = require('./protocol');
const { performance } = require('node:perf_hooks');
const { RecoveryPolicy } = require('./recovery');
// Side-channel metadata only: preserve the original error and retry semantics.
// Never copy backend messages, addresses, PINs or characteristic payloads.
const failures = new WeakMap();
const failureDetails = error => error && typeof error === 'object' ? failures.get(error) : undefined;

async function bounded(promise, ms, code = 'BLE_TIMEOUT') {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new FanError(code)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// One queue owns scanning, connecting and GATT across every configured fan.
class Transport {
  constructor(noble, timeout = 7000, authSettle = 200, recovery = {}) {
    this.noble = noble; this.timeout = timeout; this.tail = Promise.resolve();
    this.authSettle = authSettle;
    this.pending = 0; this.closed = false; this.peripheral = null;
    this.sequence = 0;
    this.generation = 0;
    this.retiredRadios = new WeakSet();
    this.rootNoble = noble;
    this.recovery = new RecoveryPolicy(recovery);
    const index = process.env.NOBLE_HCI_DEVICE_ID;
    if (process.platform === 'linux' && process.env.SVARAHOME_DEDICATED_ADAPTER === '1' && /^\d+$/.test(index)) {
      const { LinuxLinkRecovery } = require('./linux-link');
      this.linkRecovery = new LinuxLinkRecovery(index);
    }
    this.createNoble = recovery.createNoble || (process.platform === 'linux' && typeof noble.withBindings === 'function'
      ? () => noble.withBindings() : null);
    this.recoveryReadyMs = recovery.readyMs ?? 15000;
    this.recoveryLog = recovery.log || (message => console.warn('SvaraHome Bluetooth recovery: ' + message));
  }
  run(mac, pin, action) {
    if (this.closed || this.pending >= 32) return Promise.reject(new FanError('BLE_UNAVAILABLE'));
    const queued = performance.now(), attempt = ++this.sequence;
    this.pending++;
    const job = this.tail.then(async () => {
      check(!this.closed, 'BLE_UNAVAILABLE');
      const reason = this.recovery.reason();
      if (reason && this.createNoble) await this.recover(reason);
      try {
        const result = await this.session(mac, pin, action, { queued, attempt });
        this.linkRecovery?.links.delete(mac);
        this.recovery.success(mac);
        return result;
      } catch (error) {
        const stage = failureDetails(error)?.stage;
        this.recovery.failure(mac, error, Boolean(this.connecting) || stage === 'recover-disconnect', stage);
        if (this.linkRecovery && !this.closed && await this.linkRecovery.failed(mac,
          publicError(error), stage, () => !this.closed)) {
          this.recoveryLog('released a lingering fan connection after repeated missed scans.');
        }
        throw error;
      }
    });
    this.tail = job.catch(() => {}).finally(() => { this.pending--; });
    return job;
  }
  async recover(reason) {
    this.recovery.started();
    this.recoveryLog('starting; reason=' + reason + '; cooldown=5 minutes; maximum=3 per hour.');
    // Retire the entire backend before constructing another socket. Merely
    // clearing `connecting` would let late callbacks overlap new fan writes.
    const old = this.noble;
    this.generation++;
    this.connecting = true;
    this.detachRecoveryEvents?.(); this.detachRecoveryEvents = null;
    try {
      if (!this.retiredRadios.has(old)) {
        if (this.peripheral && typeof old.cancelConnect === 'function') {
          try { old.cancelConnect(this.peripheral.id || this.peripheral.address); } catch (_) { /* stop remains mandatory */ }
        }
        check(typeof old.stop === 'function', 'BLE_RECOVERY_REQUIRED');
        await bounded(Promise.resolve(old.stop()), this.recoveryReadyMs, 'BLE_RECOVERY_REQUIRED');
        this.retiredRadios.add(old);
      }
      check(!this.closed, 'BLE_UNAVAILABLE');
      const fresh = this.createNoble();
      check(fresh && fresh !== old && !this.retiredRadios.has(fresh) && typeof fresh.stop === 'function', 'BLE_RECOVERY_REQUIRED');
      this.noble = fresh; this.peripheral = null;
      const state = value => this.rootNoble.emit('stateChange', value);
      const error = () => {
        if (this.rootNoble.listenerCount('error')) this.rootNoble.emit('error', new FanError('BLUETOOTH_ERROR'));
      };
      fresh.on('stateChange', state); fresh.on('error', error);
      this.detachRecoveryEvents = () => { fresh.removeListener('stateChange', state); fresh.removeListener('error', error); };
      await new Promise((resolve, reject) => {
        let timer, finished = false;
        const finish = failure => {
          if (finished) return; finished = true;
          clearTimeout(timer); fresh.removeListener('stateChange', changed); fresh.removeListener('error', failed);
          this.abortRecovery = null;
          if (failure) reject(failure); else resolve();
        };
        const changed = value => { if (value === 'poweredOn') finish(); };
        const failed = () => finish(new FanError('BLE_RECOVERY_REQUIRED'));
        this.abortRecovery = () => finish(new FanError('BLE_UNAVAILABLE'));
        timer = setTimeout(failed, this.recoveryReadyMs);
        fresh.on('stateChange', changed); fresh.on('error', failed);
        if (fresh.state === 'poweredOn') finish();
      });
      check(!this.closed, 'BLE_UNAVAILABLE');
      this.connecting = false;
      this.recoveryLog('backend ready; queued requests remain subject to authenticated readback.');
    } catch (_) {
      // A failed stop/readiness check never permits another connection.
      this.recoveryLog('not ready; commands remain faulted; retry limited by cooldown and hourly cap.');
      throw new FanError(this.closed ? 'BLE_UNAVAILABLE' : 'BLE_RECOVERY_REQUIRED');
    }
  }
  async find(mac, step = (_stage, action) => action()) {
    check(this.noble.state === 'poweredOn', 'BLUETOOTH_NOT_READY');
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = async () => {
        this.abortScan = null;
        clearTimeout(timer); this.noble.removeListener('discover', found);
        this.noble.removeListener('stateChange', changed);
        if (this.noble.stopScanningAsync) {
          await step('scan-stop', () => bounded(this.noble.stopScanningAsync(), this.timeout, 'SCAN_STOP_FAILED'));
        } else { this.noble.stopScanning(); }
      };
      const fail = code => {
        if (settled) return; settled = true;
        cleanup().then(() => reject(new FanError(code)), reject);
      };
      const changed = state => { if (state !== 'poweredOn') fail('BLUETOOTH_NOT_READY'); };
      const found = peripheral => {
        if (!settled && String(peripheral.address).toLowerCase() === mac) {
          settled = true; cleanup().then(() => resolve(peripheral), reject);
        }
      };
      const timer = setTimeout(() => fail('FAN_NOT_FOUND'), this.timeout);
      this.abortScan = () => fail('BLE_UNAVAILABLE');
      this.noble.on('discover', found); this.noble.on('stateChange', changed);
      try { this.noble.startScanning([], true, error => { if (error) fail('SCAN_FAILED'); }); }
      catch (_) { fail('SCAN_FAILED'); }
    });
  }
  async session(mac, pin, action, context = { queued: performance.now(), attempt: 0 }) {
    const started = performance.now(), queueMs = Math.round(started - context.queued);
    let completed = 'none';
    const observed = new WeakSet();
    const step = async (stage, operation) => {
      const at = performance.now();
      try {
        const result = await operation();
        completed = stage;
        return result;
      } catch (error) {
        if (error && typeof error === 'object' && !observed.has(error)) {
          observed.add(error);
          failures.set(error, Object.freeze({ attempt: context.attempt, stage, completed, queueMs,
            stageMs: Math.round(performance.now() - at), sessionMs: Math.round(performance.now() - started) }));
        }
        throw error;
      }
    };
    await step('preflight', () => {
      check(!this.closed, 'BLE_UNAVAILABLE');
      // Retry a stalled disconnect before reusing the radio. Never overlap an
      // unresolved connection or pretend the backend has disconnected.
      check(!this.connecting, 'BLE_RECOVERY_REQUIRED');
    });
    if (this.peripheral && this.peripheral.state !== 'disconnected') {
      await step('recover-disconnect', async () => {
        try { await bounded(this.peripheral.disconnectAsync(), this.timeout, 'BLE_RECOVERY_REQUIRED'); }
        catch (_) { throw new FanError('BLE_RECOVERY_REQUIRED'); }
        check(this.peripheral.state === 'disconnected', 'BLE_RECOVERY_REQUIRED');
      });
    }
    const peripheral = await step('scan', () => this.find(mac, step));
    check(!this.closed, 'BLE_UNAVAILABLE');
    this.peripheral = peripheral;
    let expired = false;
    const generation = this.generation;
    try {
      await step('connect', async () => {
        this.connecting = true;
        // Linux HCI uses 10 ms units. Allow short interruptions during GATT discovery.
        const connection = peripheral.connectAsync(process.platform === 'linux' ? { timeout: 400 } : undefined);
        // Noble may complete a connection after its timeout. Disconnect it then.
        connection.then(() => {
          if (generation !== this.generation) return;
          this.connecting = false;
          if (expired || this.closed) { try { peripheral.disconnect(() => {}); } catch (_) { /* recovery gate remains */ } }
        }, () => { if (generation === this.generation) this.connecting = false; });
        await bounded(connection, this.timeout);
        check(!this.closed, 'BLE_UNAVAILABLE');
      });
      const chars = new Map();
      for (const service of await step('discover-services', () => bounded(peripheral.discoverServicesAsync(), this.timeout))) {
        for (const char of await step('discover-characteristics', () => bounded(service.discoverCharacteristicsAsync(), this.timeout))) chars.set(normalise(char.uuid), char);
      }
      const get = (name, property) => {
        check(!this.closed, 'BLE_UNAVAILABLE');
        const char = chars.get(UUID[name]);
        check(char && char.properties.includes(property), 'CHARACTERISTIC_UNAVAILABLE');
        return char;
      };
      const label = name => Object.hasOwn(UUID, name) ? name : 'unknown';
      const read = name => step('read-' + label(name), () => bounded(get(name, 'read').readAsync(), this.timeout));
      const write = (name, value) => step('write-' + label(name), () => {
        check(['auth', 'manual', 'silent'].includes(name), 'WRITE_NOT_ALLOWED');
        return bounded(get(name, 'write').writeAsync(value, false), this.timeout);
      });
      const secret = encodePin(pin);
      try { await write('auth', secret); } finally { secret.fill(0); }
      const confirmation = await read('confirmation');
      await step('authenticate', () => confirmAuth(confirmation));
      // Svara firmware needs a short processing interval after authentication
      // before accepting protected control writes.
      if (this.authSettle) await step('auth-settle', () => new Promise(resolve => setTimeout(resolve, this.authSettle)));
      check(!this.closed, 'BLE_UNAVAILABLE');
      return await step('action', () => action({ read, write }));
    } finally {
      expired = true;
      // Noble sets state to disconnecting even when already disconnected;
      // a second disconnect may never receive another disconnect event.
      if (peripheral.state !== 'disconnected') {
        try { await bounded(peripheral.disconnectAsync(), this.timeout); } catch (_) { /* next session retries recovery */ }
      }
      // Do not clear the peripheral: its state gates the next connection.
    }
  }
  close() {
    this.closed = true;
    this.abortRecovery?.();
    const scanning = Boolean(this.abortScan);
    this.abortScan?.();
    this.detachRecoveryEvents?.(); this.detachRecoveryEvents = null;
    if (!scanning) { try { this.noble.stopScanning(); } catch (_) { /* shutdown */ } }
    if (this.peripheral) {
      try { this.peripheral.disconnect(() => {}); } catch (_) { /* shutdown */ }
    }
    // A recovered backend is independent of the original platform singleton.
    if (this.noble !== this.rootNoble) { try { this.noble.stop(); } catch (_) { /* shutdown */ } }
  }
}
module.exports = { Transport, bounded, failureDetails };
