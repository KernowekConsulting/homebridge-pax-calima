'use strict';

const { execFile } = require('node:child_process');
const { stat } = require('node:fs/promises');
const { promisify } = require('node:util');
const execute = promisify(execFile);

// For dedicated Linux controllers only. Remember the exact kernel link left
// behind after service discovery failed. A reused handle has a new sysfs inode.
class LinuxLinkRecovery {
  constructor(index, run = execute, linkStat = stat, now = () => performance.now()) {
    if (!/^\d+$/.test(index)) throw new Error('Invalid Bluetooth controller index');
    this.controller = 'hci' + index;
    this.run = run;
    this.stat = linkStat;
    this.now = now;
    this.links = new Map();
  }
  async identity(mac) {
    const { stdout } = await this.run('/usr/bin/hcitool', ['-i', this.controller, 'con'], { timeout: 1000 });
    for (const line of stdout.split('\n')) {
      const match = /^\s*< LE ([\da-f:]+) handle (\d+) state 1 lm (?:CENTRAL|MASTER)\s*$/i.exec(line);
      if (match && match[1].toLowerCase() === mac) {
        const link = await this.stat('/sys/class/bluetooth/' + this.controller + ':' + match[2]);
        return link.ino;
      }
    }
    return null;
  }
  async failed(mac, code, stage, isOpen) {
    try {
      if (stage === 'discover-services' || stage === 'discover-characteristics') {
        this.links.delete(mac);
        const inode = await this.identity(mac);
        if (inode) this.links.set(mac, { inode, since: this.now(), misses: 0 });
        return false;
      }
      const link = this.links.get(mac);
      if (!link) return false;
      if (code !== 'FAN_NOT_FOUND' || stage !== 'scan' || await this.identity(mac) !== link.inode) {
        this.links.delete(mac);
        return false;
      }
      if (++link.misses < 2 || this.now() - link.since < 20000) return false;
      this.links.delete(mac);
      if (!isOpen()) return false;
      // Address-scoped LE Public disconnect. Never issue a controller reset.
      await this.run('/usr/bin/btmgmt', ['-i', this.controller, 'disconnect', '-t', '1', mac], { timeout: 2000 });
      return true;
    } catch {
      this.links.delete(mac);
      return false;
    }
  }
}
module.exports = { LinuxLinkRecovery };
