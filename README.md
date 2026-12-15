<p align="center">
    <h1 align="center">Homebridge Coway</h1>
</p>

Homebridge Coway is a homebridge plugin to support Coway purifier products in Apple Home Ecosystem.
Features include water purifiers with locks and air purifiers with air quality, humidity, temperature, and more.

## Coway ID preview

**Coway ID currently supports pairing and a read-only discovery check.** Applying it leaves cached accessories in HomeKit with their existing UUIDs, but readings and commands are unavailable. Keep a working legacy configuration in place if you need those features. Existing username/password configurations still select legacy sign-in and log a retirement warning. Coway ID never falls back to password sign-in.

In the Homebridge UI, open the Coway plugin settings and enter the public client ID supplied by Coway. Select **Sign in**, open the displayed address or scan the locally generated QR code, compare the code on Coway's page, and approve there. Keep settings open during pairing. Cancel or retry if needed. **Apply Coway ID and save** switches the platform to `authMode: "device"`, saves `clientId`, and removes the legacy sign-in fields. Restart Homebridge after switching modes.

The settings server and Homebridge must share the same Homebridge storage and service account. The plugin keeps one client/account binding, installation UUID and token set in `homebridge-coway/session.json` under that storage. The directory and file use owner-only permissions on POSIX. Protect the file and backups as credentials. Never share or copy it between installations. **Re-authenticate** renews the same account. **Sign out** clears local credentials, tries remote revocation and retains the installation UUID. Sign out before changing account or client. Closing settings during pairing may require requesting a new code.

### Device compatibility

The original driver uses `iocareapi.iot.coway.com`, page zero of `user-devices`, `devices-conn`, per-device `control`, `home` and `filter-info`, plus `control-device` with a `funcList` and transaction codes. Coway ID uses the separate `iocare.iotsvc.coway.com` API. The preview reads `/api/v1/com/places` and each recognized place's devices. It only compares candidate string IDs from arrays or a `data` array. These shapes, pagination and the relationship between device IDs and legacy barcodes need live validation. An ID match cannot establish cache ownership. No new accessory, control-status, control-param, supplies, timer, profile or notice mapping is assumed. Neither mode removes devices based on a partial list.

Run `npm ci` and `npm test` for the offline suite.

### Live validation checklist

1. Back up the configuration and accessory cache. Use a separate test bridge. Signing in affects a real Coway account.
2. Check cancel and approval, then save and restart. Confirm the same installation and cached UUIDs survive. Compare discovery counts with IoCare. Confirm writes fail and no secrets appear in logs or configuration.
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
