# Set up CO₂ Clear

You need a CO₂ sensor in Apple Home and a home hub to run the automations. SvaraHome receives the on and off requests from Home. It cannot measure CO₂ or tell you when the air has cleared.

## Add two automations

1. When your room’s sensor reports high CO₂, switch **CO₂ Clear** on for the fan in that room. Leave the automation’s automatic turn-off timer disabled.
2. When the same sensor reports acceptable CO₂, switch **CO₂ Clear** off. Using Fan Off or Pause would pause normal ventilation.

If Home only offers the high event, try a HomeKit automation editor such as Controller for HomeKit. Look for both Yes and No under Carbon Dioxide Detected. If your sensor reports only a number, use the thresholds appropriate for your setup in an editor that supports them. Check both rules before relying on them. Disable any older rule that starts Boost for the same event.

## Check the room after a restart

This extra step is optional and off by default. In Plugin Config, enable **Ask Apple Home to check CO₂ after a restart** for the chosen fan. Keep CO₂ Clear enabled.

1. In Apple Home, create a sensor automation for motion detected by that fan’s **CO₂ Recheck**. This virtual sensor asks Home to check the room. It does not detect movement.
2. Convert the action to a shortcut. Read the current CO₂ state from your real sensor.
3. Switch the same fan’s **CO₂ Clear** on if high or off if acceptable. If the reading is unavailable, stop without sending either action. Keep the two regular automations.

After the fan reconnects, SvaraHome repeats the request while it waits for an answer. A pending manual command takes priority. A previous high reading alone cannot start the fan. An existing session keeps its remaining time. If the limit has passed, the startup check cannot restart that session.

## What to expect

CO₂ Clear shows On once the fan confirms its timer. The fan tile shows measured speed, which can take a few seconds to settle. The default target is 2400 RPM, subject to the fan’s configured limit.

The fan runs on a short timer, normally 15 minutes. SvaraHome renews it until the all-clear or the maximum running time, normally one hour. Repeated On requests during a session do not extend that limit. If the bridge stops, the last timer can still run to expiry.

Fan, Boost and Pause take priority. Ending CO₂ Clear returns control to the fan, which may still run for humidity. To remove the feature, disable its Home automations before hiding the controls in Plugin Config.
