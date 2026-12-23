<p align="center">
    <h1 align="center">Homebridge Coway</h1>
</p>

Homebridge Coway is a homebridge plugin to support Coway purifier products in Apple Home Ecosystem.
Features include water purifiers with locks and air purifiers with air quality, humidity, temperature, and more.

## Homebridge compatibility

The plugin supports Homebridge 1.x starting at 1.8.0 and Homebridge 2.x. It uses HomeKit (HAP) and keeps the existing `Coway` platform name and accessory IDs.

Use Node.js 22.12 or later in the 22.x line, 24.x, or 26.x. Choose a version supported by your Homebridge release too. [Homebridge 2.6.0](https://github.com/homebridge/homebridge/blob/v2.6.0/package.json) requires at least 22.20 on the 22.x line.

## Coway ID preview

**Coway ID currently supports pairing and a read-only discovery check.** Applying it leaves cached accessories in HomeKit with their existing UUIDs, but readings and commands are unavailable. Keep a working legacy configuration in place if you need those features. Existing username/password configurations still select legacy sign-in and log a retirement warning. Coway ID never falls back to password sign-in.

Open the Coway plugin settings and select **Sign In**. The plugin uses the bundled public Coway client ID, so users do not enter an ID. Open the link or scan the QR code, match the code on Coway’s website, and approve there. Keep the settings window open. Select **Apply and Save** after approval and restart Homebridge. Saving enables device mode for Korea and removes the legacy credentials from this platform configuration. Devices registered only in the original IoCare app do not appear in IoCare+. Check model compatibility before changing any existing registration.

Legacy password sign-ins stop December 23, 2026 at 15:00 UTC, and legacy token refresh stops December 30 at 15:00 UTC. If a preview installation already has a test pairing, use **Sign Out** or **Disconnect** before signing in with the bundled ID. Do not publish or embed the development client ID.

The settings server and Homebridge must share the same Homebridge storage and service account. The plugin keeps one client/account binding, installation UUID and token set in `homebridge-coway/session.json` under that storage. The directory and file use owner-only permissions on POSIX. Protect the file and backups as credentials. Never share or copy it between installations. **Sign In Again** renews the same account. **Sign Out** clears local credentials, tries remote revocation and retains the installation UUID. Sign out before changing account or client. Closing settings during pairing may require requesting a new code.

### Device compatibility

The original driver uses `iocareapi.iot.coway.com`, page zero of `user-devices`, `devices-conn`, per-device `control`, `home` and `filter-info`, plus `control-device` with a `funcList` and transaction codes. Coway ID uses the separate `iocare.iotsvc.coway.com` API.

Discovery requires an explicit `"region": "KOR"` setting. Korea is the only supported profile. The plugin sends `region: KOR` and `Accept-Language: ko-KR` only on read-only IoCare requests. It lists places with `countryCode=KR`, `langCd=ko` and `timezoneId=Asia/Seoul`, starting at page 1 with 20 records per page. It checks at most five place pages and the first device page for each recognized place.

The settings page and logs distinguish no places, places with zero devices, unverified device records, incomplete discovery and failure. Zero devices requires a successful empty list and a zero device count for every place. This describes only what the regional API returned. The plugin does not infer device identity from a nonempty response. Device readings and commands remain disabled. Neither mode removes cached accessories based on a partial list.

Run `npm ci` and `npm test` for the offline suite.

### Live validation checklist

1. Back up the configuration and accessory cache. Use a separate test bridge. Signing in affects a real Coway account.
2. Check cancel and approval, then save and restart. Confirm the same installation and cached UUIDs survive. Compare the discovery result with IoCare. Confirm writes fail and no secrets appear in logs or configuration.
3. Check token refresh, rotation, reconnect and explicit sign-out. Verify the device and control schemas with sanitized samples before enabling any commands. Restore the backup to roll back.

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
