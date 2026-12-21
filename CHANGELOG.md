# Changelog

## 2.6.2-beta.1

Boost stays visible even if the fan reports an invalid speed. Pending Boost and Pause requests expire after two minutes. With your own CO₂ sensor and an optional Apple Home automation, CO₂ Clear can resume after a restart.

## 2.6.1

Boost, Pause and CO₂ Clear retry sooner when Bluetooth drops. The Home fan tile now follows measured speed more closely as the fan speeds up or slows down.

## 2.6.0

- Added optional **CO₂ Clear** for extra ventilation when your sensor reports high CO₂. Set the fan speed and maximum running time in Plugin Config, then add the high and clear automations in Home.
- Fan, Boost and Pause take priority over CO₂ Clear. Ending CO₂ Clear returns the fan to its own automatic ventilation.
- Boost and CO₂ Clear retry sooner when Bluetooth discovery misses the fan. On Linux, SvaraHome can also recover its Bluetooth connection after a prolonged interruption.

## 2.5.2

- Now verified by Homebridge.

## 2.5.1

- Set a conservative 2400 RPM default limit for temporary Boost and speed-slider requests, avoiding a rejected high-speed command that can put some fans into Pause. Explicit per-fan limits remain available.

## 2.5.0

- Introduced **SvaraHome**, with a new name and house-and-fan identity.
- Added a working **Boost Fan** switch for timed extra ventilation and early cancellation.
- Made **Fan Off** a timed pause and **Fan On** a return to automatic ventilation from either Pause or Boost. Added **Pause Fan** as an optional separate control.
- Added fan-managed timers so temporary actions can end while Homebridge is disconnected.
- Changed the speed slider to control a temporary session, preserving saved ventilation speed presets. Added an optional requested-speed limit for each fan.
- Updated controls to show confirmed state and measured speed, with communication faults for failed commands or stale/invalid readings.
- Added retries for temporary Bluetooth failures and retention of the newest waiting request across child-bridge restarts. A newer command replaces it; rejected authentication and incompatible responses stop retries.
- Required each fan’s address and its own six- or eight-digit PIN, with authentication confirmed before controls.
- Changed quiet-hours handling to save changed schedules once and preserve later edits made in the official app.
- Removed unsupported temperature, humidity and light tiles, and replaced the old event-only Boost service. Preserved fan accessory identities and room assignments.
- Added support for Node 22/24 with Homebridge 1/2.
- Added setup guidance through the [SvaraHome website](https://homebridge.svarahome.kernowekconsulting.co.uk).
