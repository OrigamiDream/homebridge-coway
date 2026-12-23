import {API, APIEvent, DynamicPlatformPlugin, HAPStatus, Logging, PlatformAccessory, PlatformConfig} from "homebridge";
import {AccessToken, CowayService} from "./coway";
import {CowayConfig} from "./interfaces/config";
import {Accessory, AccessoryInterface} from "./accessories/accessory";
import {Constants, DeviceType, IoCareEndpoint} from "./enumerations";
import {MarvelAirPurifier} from "./accessories/air-purifiers/marvel-air-purifier";
import {DriverWaterPurifier} from "./accessories/water-purifiers/driver-water-purifier";
import {Device} from "./interfaces/device";
import {CowayId} from "./auth/coway-id";
import {COWAY_PUBLIC_CLIENT_ID} from "./auth/public-client";
import {Reconnect} from "./auth/http";
import {DiscoveryStatus, SessionStore, validClient} from "./auth/store";
import {IoCareDiscovery} from "./iocare";
import compareSemanticVersion from "semver-compare";

const discoveryMessages: Record<DiscoveryStatus, string> = {
    no_places: "IoCare returned no places for Korea.",
    empty: "IoCare returned places with zero devices for Korea.",
    unmapped: "IoCare returned device records. Their format is unverified.",
    incomplete: "IoCare discovery was incomplete or inconsistent. Check the selected region.",
    failed: "IoCare discovery failed or returned an unsupported response."
};

type AccessoryTypes =
    typeof DriverWaterPurifier |
    typeof MarvelAirPurifier;

export class CowayPlatform implements DynamicPlatformPlugin {

    private readonly service: CowayService;
    private readonly config?: CowayConfig;
    private readonly accessories: Accessory<AccessoryInterface>[] = [];
    private readonly unidentifiedUUIDs = new Set<string>();
    private readonly accessoryRegistry: { [deviceType in DeviceType]: AccessoryTypes } = {
        [DeviceType.DRIVER_WATER_PURIFIER]: DriverWaterPurifier,
        [DeviceType.MARVEL_AIR_PURIFIER]: MarvelAirPurifier
    };

    private accessToken?: AccessToken;
    private timer?: NodeJS.Timeout;
    private stopped = false;

    constructor(private readonly log: Logging,
                config: PlatformConfig,
                private readonly api: API) {

        this.service = new CowayService(this.log);
        api.on(APIEvent.SHUTDOWN, () => {
            this.stopped = true;
            clearTimeout(this.timer);
        });

        const legacy = config.authMode === "legacy" ||
            (config.authMode === undefined && config.clientId === undefined && config.username && config.password);
        if (!legacy) {
            const clientId = config.clientId === undefined ? COWAY_PUBLIC_CLIENT_ID : config.clientId;
            if ((config.authMode !== undefined && config.authMode !== "device") || !validClient(clientId)) {
                this.log.warn("Configure Coway ID in the plugin settings. Cached devices remain unavailable.");
                return;
            }
            if (config.region !== "KOR") {
                this.log.warn("Select a supported IoCare region in Coway settings and restart Homebridge. Discovery is disabled.");
                return;
            }
            api.on(APIEvent.DID_FINISH_LAUNCHING, () => this.observePairing(clientId, config.region));
            return;
        }
        this.log.warn("Using existing legacy password sign-in. Coway is retiring this method.");
        if (!config.username || !config.password) {
            this.log.warn("Legacy configuration is incomplete.");
            return;
        }
        const hapVersion = api.hap.HAPLibraryVersion();
        if (compareSemanticVersion(hapVersion, "0.10.3") < 0) {
            this.log.error("The HAP-NodeJS prerequisite version is 0.10.3. Currently on " + hapVersion);
            return;
        }
        this.config = {username: config.username, password: config.password};
        api.on(APIEvent.DID_FINISH_LAUNCHING, async () => {
            try {
                this.accessToken = await this.service.signIn(this.config);
                if (this.accessToken?.accessToken && await this.configureCowayDevices()) {
                    await this.refreshDevicesParallel();
                }
            } catch {
                this.log.warn("Legacy sign-in or discovery failed. Check Coway settings.");
            }
        });
    }

    private async observePairing(clientId: string, region: "KOR") {
        const auth = new CowayId(new SessionStore(this.api.user.storagePath()));
        const discovery = new IoCareDiscovery(auth, clientId, region);
        let lastPairing: string | undefined;
        let lastMessage: string | undefined;
        const check = async () => {
            try {
                const session = await auth.authorized(clientId);
                if (lastPairing !== session.pairing) {
                    let result: DiscoveryStatus;
                    try {
                        result = await discovery.inspect(session.pairing);
                    } catch (error) {
                        if (error instanceof Reconnect) throw error;
                        result = "failed";
                    }
                    if (session.discovery !== result) {
                        await auth.store.update(state => {
                            if (state.session?.pairing !== session.pairing) throw new Reconnect();
                            state.session.discovery = result;
                        });
                    }
                    const message = discoveryMessages[result] + " Cached readings and controls remain disabled.";
                    if (message !== lastMessage) {
                        if (result === "failed" || result === "incomplete") this.log.warn(message);
                        else this.log.info(message);
                    }
                    lastMessage = message;
                    if (result !== "failed" && result !== "incomplete") lastPairing = session.pairing;
                }
            } catch (error) {
                const message = error instanceof Reconnect
                    ? "Pair or reconnect Coway ID in plugin settings. Cached devices remain unavailable."
                    : "Coway ID or IoCare response unavailable or unsupported. Cached devices remain unavailable.";
                if (message !== lastMessage) this.log.warn(message);
                lastMessage = message;
            }
            if (!this.stopped) this.timer = setTimeout(check, 60000);
        };
        await check();
    }

    async refreshDevicesParallel() {
        try {
            await Promise.all(this.accessories.map(async accessory => {
                if (accessory.getPlatformAccessory().context.configured) {
                    await accessory.refresh(await accessory.refreshDevice());
                }
            }));
        } catch {
            this.log.warn("Could not refresh a Coway device.");
        }
        if (!this.stopped) this.timer = setTimeout(() => this.refreshDevicesParallel(), 5000);
    }

    // A cached HAP characteristic with no listener can accept a write locally.
    // Fail closed until a compatible driver can handle the device.
    private setUnavailable(accessory: PlatformAccessory, unavailable: boolean) {
        const reject = () => { throw new this.api.hap.HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE); };
        for (const service of accessory.services) {
            if (service.UUID === this.api.hap.Service.AccessoryInformation.UUID) continue;
            for (const characteristic of service.characteristics) {
                if (unavailable) characteristic.onGet(reject).onSet(reject);
                else {
                    characteristic.removeOnGet();
                    characteristic.removeOnSet();
                }
            }
        }
    }

    configureAccessory(platformAccessory: PlatformAccessory) {
        this.setUnavailable(platformAccessory, true);
        const context = platformAccessory.context as AccessoryInterface;
        if (!this.config) return;

        const accessoryType = this.accessoryRegistry[<DeviceType> context.deviceType];
        if (!accessoryType || !context.deviceInfo?.barcode) {
            // Homebridge still owns this UUID even when no driver can restore it.
            this.unidentifiedUUIDs.add(platformAccessory.UUID);
            return;
        }
        const accessory = new accessoryType(this.log, this.api, context.deviceInfo, this.service, platformAccessory);
        this.accessories.push(accessory);
        platformAccessory.context.configured = false;
    }

    async checkAndRefreshDevicesOnline(devices: Device[]) {
        const response = await this.service.executeIoCareGetPayload(IoCareEndpoint.GET_DEVICE_CONNECTIONS, {
            devIds: devices.map((e) => e.barcode).join(','),
        }, this.accessToken);
        for(const info of response.data) {
            devices.filter((e) => e.barcode === info['devId'])
                .forEach((e) => {
                    e.netStatus = info['netStatus'];
                });
        }
    }

    async configureCowayDevices(): Promise<boolean> {
        // retrieve total 100 accessories in once
        const response = await this.service.executeIoCareGetPayload(IoCareEndpoint.GET_USER_DEVICES, {
            pageIndex: '0',
            pageSize: '100',
        }, this.accessToken).catch((error) => {
            return error.response;
        });
        if(!Array.isArray(response?.data?.deviceInfos)) {
            this.log.error('Coway service is offline.');
            return false;
        }
        const deviceInfos: any[] = response.data.deviceInfos;
        if(!deviceInfos.length) {
            this.log.warn("No Coway devices in your account");
            return false;
        }

        const devices: Device[] = deviceInfos.map((e) => e as Device);
        await this.checkAndRefreshDevicesOnline(devices);
        for(const device of devices) {
            await this.addAccessory(device);
        }

        // Page zero is never proof of removal. Leave unmatched entries unavailable.
        return true;
    }

    async addAccessory(deviceInfo: Device) {
        const deviceType = <DeviceType> deviceInfo.dvcTypeCd;
        const uuid = this.api.hap.uuid.generate(deviceInfo.barcode);
        if (this.unidentifiedUUIDs.has(uuid)) {
            this.log.warn("Cached device identity is incomplete. Controls remain disabled.");
            return;
        }
        if(!this.accessories.find(accessory => accessory.getPlatformAccessory().UUID === uuid)) {
            const accessoryType = this.accessoryRegistry[deviceType];
            if(!accessoryType) {
                this.log.warn("The accessory is not supported: %s (%d)", deviceInfo.dvcNick, deviceInfo.dvcTypeCd);
                return;
            }
            this.log.info("Adding new accessory: %s (%s)", deviceInfo.dvcNick, deviceInfo.prodName);

            const platformAccessory = new this.api.platformAccessory(deviceInfo.dvcNick, uuid);
            // Offline drivers have no live status to populate their initial context.
            platformAccessory.context = {deviceType, deviceInfo, init: false, configured: false};
            const accessory = new accessoryType(this.log, this.api, deviceInfo, this.service, platformAccessory);

            this.accessories.push(accessory);

            accessory.configureCredentials(this.config!, this.accessToken!);
            await accessory.configure();

            platformAccessory.context.configured = true;

            this.api.registerPlatformAccessories(Constants.PLUGIN_NAME, Constants.PLATFORM_NAME, [ platformAccessory ]);
        } else {
            this.log.info("Restoring existing accessory: %s (%s)", deviceInfo.dvcNick, deviceInfo.prodName);
            for (const accessory of this.accessories.filter(accessory => accessory.getPlatformAccessory().UUID === uuid)) {
                const context = accessory.getPlatformAccessory().context;
                if (context.deviceType !== deviceType || context.deviceInfo.barcode !== deviceInfo.barcode ||
                    (context.deviceInfo.mbrSeq && context.deviceInfo.mbrSeq !== deviceInfo.mbrSeq)) {
                    this.log.warn("Cached device identity changed. Controls remain disabled.");
                    continue;
                }
                accessory.configureCredentials(this.config!, this.accessToken!);
                await accessory.configure();
                this.setUnavailable(accessory.getPlatformAccessory(), false);

                const platformAccessory = accessory.getPlatformAccessory();
                platformAccessory.context.init = false;
                platformAccessory.context.deviceInfo = deviceInfo;
                platformAccessory.context.deviceType = deviceType;
                platformAccessory.context.configured = true;
            }
        }
    }
}
