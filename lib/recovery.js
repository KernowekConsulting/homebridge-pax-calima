'use strict';

const { performance } = require('node:perf_hooks');
const { publicError } = require('./protocol');
const RADIO_ERRORS = new Set(['BLE_OPERATION_FAILED', 'BLE_TIMEOUT', 'BLE_RECOVERY_REQUIRED',
  'FAN_NOT_FOUND', 'SCAN_FAILED', 'SCAN_STOP_FAILED', 'BLUETOOTH_NOT_READY', 'BLUETOOTH_ERROR']);

// Count completed attempts. A missing fan with a previously successful read
// gets one backend recovery per outage, even while its peer is responding.
class RecoveryPolicy {
  constructor(options = {}) {
    this.now = options.now || (() => performance.now());
    this.stallMs = options.stallMs ?? 30000;
    this.silenceMs = options.silenceMs ?? 120000;
    this.stallAttempts = options.stallAttempts ?? 3;
    this.failureAttempts = options.failureAttempts ?? 6;
    this.cooldownMs = options.cooldownMs ?? 300000;
    this.windowMs = options.windowMs ?? 3600000;
    this.maxRecoveries = options.maxRecoveries ?? 3;
    this.lastSuccess = this.now();
    this.stall = null;
    this.fans = new Map();
    this.seen = new Set();
    this.recovered = new Set();
    this.recoveries = [];
    this.lastRecovery = -Infinity;
  }
  success(mac) {
    this.lastSuccess = this.now();
    this.fans.delete(mac);
    this.seen.add(mac);
    this.recovered.delete(mac);
    this.stall = null;
  }
  failure(mac, error, stalled, stage) {
    if (!stalled) this.stall = null;
    const code = publicError(error);
    if (!RADIO_ERRORS.has(code)) {
      this.fans.delete(mac);
      return;
    }
    const fan = this.fans.get(mac) || { since: this.now(), attempts: 0 };
    fan.attempts = Math.min(fan.attempts + 1, 1000000);
    const discoveryFailed = stage === 'discover-services' || stage === 'discover-characteristics';
    if (discoveryFailed) fan.connectedDuringOutage = true;
    if (code === 'FAN_NOT_FOUND' || discoveryFailed) {
      fan.missingSince ??= this.now();
      fan.misses = (fan.misses || 0) + 1;
    } else {
      fan.missingSince = undefined;
      fan.misses = 0;
      fan.connectedDuringOutage = false;
    }
    this.fans.set(mac, fan);
    if (stalled) {
      this.stall ||= { since: this.now(), attempts: 0 };
      this.stall.attempts++;
    }
  }
  reason() {
    const now = this.now();
    this.recoveries = this.recoveries.filter(at => now - at < this.windowMs);
    if (now - this.lastRecovery < this.cooldownMs || this.recoveries.length >= this.maxRecoveries) return null;
    if (this.stall && this.stall.attempts >= this.stallAttempts && now - this.stall.since >= this.stallMs) return 'stalled connection';
    if (now - this.lastSuccess >= this.silenceMs && [...this.fans.values()].some(fan =>
      fan.attempts >= this.failureAttempts && now - fan.since >= this.silenceMs)) return 'no successful fan readback';
    for (const [mac, fan] of this.fans) {
      if ((this.seen.has(mac) || fan.connectedDuringOutage) && !this.recovered.has(mac) && fan.misses >= this.failureAttempts &&
        now - fan.missingSince >= this.silenceMs) return fan.connectedDuringOutage
          ? 'fan repeatedly failed service discovery' : 'previously reachable fan missing from scans';
    }
    return null;
  }
  started() {
    const now = this.now();
    this.recoveries.push(now); this.lastRecovery = now;
    for (const [mac, fan] of this.fans) if ((this.seen.has(mac) || fan.connectedDuringOutage) && fan.misses) this.recovered.add(mac);
    this.stall = null; this.fans.clear(); this.lastSuccess = now;
  }
}

module.exports = { RecoveryPolicy };
