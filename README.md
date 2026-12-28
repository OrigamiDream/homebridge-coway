<p align="center">
    <h1 align="center">Homebridge Coway</h1>
</p>

Homebridge Coway is a homebridge plugin to support Coway purifier products in Apple Home Ecosystem.
Features include water purifiers with locks and air purifiers with air quality, humidity, temperature, and more.

## Homebridge compatibility

The plugin supports Homebridge 1.x starting at 1.8.0 and Homebridge 2.x. It uses HomeKit (HAP) and keeps the existing `Coway` platform name and accessory IDs.

Use Node.js 22.12 or later in the 22.x line, 24.x, or 26.x. Choose a version supported by your Homebridge release too. [Homebridge 2.6.0](https://github.com/homebridge/homebridge/blob/v2.6.0/package.json) requires at least 22.20 on the 22.x line.

## Coway ID and IoCare+

The Korean IoCare+ integration selects an air or water purifier driver from the device family and category reported by Coway. Model names appear in HomeKit. Product codes are never required for discovery. Existing username/password configurations still select legacy sign-in. Coway ID never falls back to password sign-in.

Open the Coway plugin settings and select **Sign In**. The plugin uses the bundled public Coway client ID, so users do not enter an ID. Open the link or scan the QR code, match the code on Coway’s website, and approve there. Keep the settings window open. Select **Apply and Save** after approval and restart Homebridge. Saving enables device mode for Korea and removes the legacy credentials from this platform configuration. Devices registered only in the original IoCare app do not appear in IoCare+. Check model compatibility before changing any existing registration.

Legacy password sign-ins stop December 23, 2026 at 15:00 UTC, and legacy token refresh stops December 30 at 15:00 UTC. If a preview installation already has a test pairing, use **Sign Out** or **Disconnect** before signing in with the bundled ID. Do not publish or embed the development client ID.

The settings server and Homebridge must share the same Homebridge storage and service account. The plugin keeps one client/account binding, installation UUID and token set in `homebridge-coway/session.json` under that storage. The directory and file use owner-only permissions on POSIX. Protect the file and backups as credentials. Never share or copy it between installations. **Sign In Again** renews the same account. **Sign Out** clears local credentials, tries remote revocation and retains the installation UUID. Sign out before changing account or client. Closing settings during pairing may require requesting a new code.

### Air purifier controls

The MARVEL driver requires recognizable power, mode and fan speed readings. In Apple Home, select automatic or manual operation and adjust fan speed through six levels (Silent, Weak, Medium, Strong, Turbo and My Pet). Setting speed to zero turns the purifier off. A positive speed wakes the purifier and selects that level.

The display appears as a light with three brightness levels when reported. Setting brightness to zero turns off the display. Turning the display on can also power on the purifier.

Air quality uses the worse PM2.5 or PM10 reading and falls back to the purifier’s reported grade. The plugin adds PM2.5, PM10, VOC density, temperature and humidity as measurements become available. A failed sensor request leaves the controls usable. Air purifier tests use simulated IoCare+ responses. The control mappings come from the existing MARVEL driver and still need confirmation on a paired air purifier.

### Water purifier controls

The DRIVER water purifier integration requires valid readings for both locks.

| HomeKit lock | Locked | Unlocked |
| --- | --- | --- |
| Hot Water | Hot water lock enabled | Hot water lock disabled |
| Cold Water | Cooling off | Cooling on |

Cold Water follows the original plugin’s lock convention for the [cold water function](https://www.coway.com/core/product/fmanual/download/55#page=17). It does **not** isolate the water supply. Neither control dispenses water or changes the separate all-buttons lock. The old valve indicator is removed when a matching legacy accessory migrates because the reported volume can remain nonzero when the purifier is idle.

### Updates and discovery

The plugin checks connectivity and status every 30 seconds. Devices in the same family can expose different controls. Each driver checks the current status before sending a command and rejects unrecognized values. A HomeKit change sends one setting at a time and waits for a matching status reading. An offline purifier, unknown state, or unconfirmed command reports a communication failure. Check IoCare+ or the appliance before retrying a failed command. Live verification covers CHP-7210N discovery and reads. Command and readback tests use a simulated API.

Select **Apply and Save** if a preview configuration still references an earlier client after pairing. Restart Homebridge after saving. The plugin uses `"region": "KOR"` and reads up to five pages of places and five pages of devices per place, with 20 records per page. It checks the inventory again every five minutes. Unsupported, conflicting or incomplete records cannot enable controls. Matching purifiers retain their accessory UUIDs and reuse compatible HomeKit services. Unmatched cached accessories stay unavailable.

Run `npm ci` and `npm test` for the offline suite.

## Legacy driver coverage

The legacy driver was tested with the following models.
- AP-1521B-WT `MARVEL`
- CHP-7210N(BG) `DRIVER`


### Legacy accessory features

#### MARVEL Air Purifiers
- Turning purifier on and off
- Turning the fan on and off
- Getting and setting rotation speed of the fan (6 levels)
- Getting and setting fan operation mode (manual / automatic)
- Turning the LED display on and off
- Getting and setting brightness of the LED display (3 levels)
- Getting current humidity, temperature and air quality
- Getting current PM2.5, PM10 dusts and VOCs

#### DRIVER Water Purifiers
- Getting and setting locks of water valve (cold / hot)
