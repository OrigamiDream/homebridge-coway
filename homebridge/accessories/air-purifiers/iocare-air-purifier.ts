import type {API, Characteristic, CharacteristicValue, PlatformAccessory, Service} from "homebridge";
import type {IoCareClient, IoCareDevice} from "../../iocare";
import {IoCarePurifier} from "../iocare-purifier";
import type {IndoorAirQuality} from "./interfaces";
import {Field, Light, Mode, Power} from "./enumerations";
import {AirCommand, AirStatus, BRIGHTNESS_STEP, decodeAir, decodeSensors, particulateQuality, SPEED_STEP, speedCommand} from "./marvel";

type Reading = (status: AirStatus) => number | boolean | undefined;

export class IoCareAirPurifier extends IoCarePurifier<AirStatus, AirCommand> {
    private readonly readings = new Map<Characteristic, Reading>();
    private readonly quality: Service;
    private display?: Service;
    private sensors: IndoorAirQuality = {};
    private measured = 0;

    constructor(api: API, client: IoCareClient, device: IoCareDevice, pairing: string, accessory: PlatformAccessory) {
        super(api, client, device, pairing, accessory);
        const {Service, Characteristic: C, Formats} = api.hap;
        const purifier = accessory.getService(Service.AirPurifier) ??
            accessory.addService(new Service.AirPurifier(device.name));
        purifier.setPrimaryService(true);
        this.bind(purifier.getCharacteristic(C.Active), s => s.on ? C.Active.ACTIVE : C.Active.INACTIVE)
            .onSet(value => {
                if (value !== C.Active.ACTIVE && value !== C.Active.INACTIVE) throw this.invalid();
                return this.change((s, signal) => this.power(s, value === C.Active.ACTIVE, signal));
            });
        this.bind(purifier.getCharacteristic(C.CurrentAirPurifierState), s => {
            if (!s.on) return C.CurrentAirPurifierState.INACTIVE;
            if (s.mode === Mode.SILENT || s.level === 0) return C.CurrentAirPurifierState.IDLE;
            return C.CurrentAirPurifierState.PURIFYING_AIR;
        });
        this.bind(purifier.getCharacteristic(C.TargetAirPurifierState), s =>
            s.mode === Mode.AUTO_DRIVING ?
                C.TargetAirPurifierState.AUTO : C.TargetAirPurifierState.MANUAL)
            .onSet(value => this.setMode(value));
        this.bind(purifier.getCharacteristic(C.RotationSpeed), s =>
            s.level * SPEED_STEP)
            .setProps({format: Formats.FLOAT, minValue: 0, maxValue: 100, minStep: SPEED_STEP})
            .onSet(value => this.setSpeed(value));

        this.quality = accessory.getService(Service.AirQualitySensor) ??
            accessory.addService(new Service.AirQualitySensor("Air Quality"));
        this.bind(this.quality.getCharacteristic(C.AirQuality), s => {
            if (!s.on) return C.AirQuality.UNKNOWN;
            const measured = particulateQuality(api, this.measurements());
            if (measured !== C.AirQuality.UNKNOWN) return measured;
            // Coway has four grades. Preserve the best and worst endpoints.
            return [C.AirQuality.UNKNOWN, C.AirQuality.EXCELLENT, C.AirQuality.GOOD,
                C.AirQuality.FAIR, C.AirQuality.POOR][s.grade ?? 0];
        });
        this.addOptionalServices();
    }

    private bind(characteristic: Characteristic, read: Reading) {
        this.readings.set(characteristic, read);
        return characteristic.onGet(async () => {
            const value = read(await this.current());
            if (value === undefined) throw this.unavailable();
            return value;
        });
    }

    private measurements() {
        return Date.now() - this.measured <= 75000 ? this.sensors : {};
    }

    // Reuse old services, including optional ones first seen after an offline
    // restart. A missing reading is unavailable until it is reported again.
    private addOptionalServices(state?: AirStatus) {
        const {Characteristic: C, Service, Formats} = this.api.hap;
        const item = this.accessory;
        if (!this.display && (state?.light !== undefined || item.getService(Service.Lightbulb))) {
            this.display = item.getService(Service.Lightbulb) ?? item.addService(new Service.Lightbulb("Display"));
            this.bind(this.display.getCharacteristic(C.On), s => s.light === undefined ? undefined : s.on && s.light)
                .onSet(value => {
                    if (typeof value !== "boolean") throw this.invalid();
                    return this.change((s, signal) => this.light(s, value, signal));
                });
        }
        if (this.display && (state?.brightness !== undefined || this.display.testCharacteristic(C.Brightness))) {
            const brightness = this.display.getCharacteristic(C.Brightness);
            if (!this.readings.has(brightness)) {
                this.bind(brightness, s => {
                    if (s.brightness === undefined || s.light === undefined) return undefined;
                    return s.on && s.light ? s.brightness * BRIGHTNESS_STEP : 0;
                }).setProps({format: Formats.FLOAT, minValue: 0, maxValue: 100, minStep: BRIGHTNESS_STEP})
                    .onSet(value => this.setBrightness(value));
            }
        }
        for (const [type, key] of [[C.PM2_5Density, "pm25Density"], [C.PM10Density, "pm10Density"],
            [C.VOCDensity, "vocDensity"]] as const) {
            if (this.sensors[key] === undefined && !this.quality.testCharacteristic(type)) continue;
            const characteristic = this.quality.getCharacteristic(type);
            if (!this.readings.has(characteristic)) this.bind(characteristic, () => this.measurements()[key]);
        }
        for (const [type, characteristic, key, name] of [
            [Service.HumiditySensor, C.CurrentRelativeHumidity, "humidity", "Humidity"],
            [Service.TemperatureSensor, C.CurrentTemperature, "temperature", "Temperature"]
        ] as const) {
            const cached = item.getService(type);
            if (!cached && this.sensors[key] === undefined) continue;
            const reading = (cached ?? item.addService(new type(name))).getCharacteristic(characteristic);
            if (!this.readings.has(reading)) this.bind(reading, () => this.measurements()[key]);
        }
    }

    protected async readStatus(signal: AbortSignal) {
        return decodeAir(await this.client.readStatus(this.device, this.pairing, signal));
    }

    protected async poll(signal: AbortSignal) {
        const state = await this.readStatus(signal);
        this.sensors = state.on ? decodeSensors(await this.client.readSensors(this.device, this.pairing, signal)) : {};
        this.measured = Date.now();
        return state;
    }

    protected update(state?: AirStatus) {
        if (!state?.on) this.sensors = {};
        if (state) {
            const previousSize = this.readings.size;
            this.addOptionalServices(state);
            // Optional services and characteristics may first appear after registration.
            if (this.readings.size !== previousSize) this.api.updatePlatformAccessories([this.accessory]);
        }
        for (const [characteristic, read] of this.readings) {
            const value = state && read(state);
            characteristic.updateValue(value ?? this.unavailable());
        }
    }

    private async set(before: AirStatus, setting: AirCommand, matches: (s: AirStatus) => boolean, signal: AbortSignal) {
        if (matches(before)) return before;
        return this.confirm(setting, matches, signal);
    }

    private power(s: AirStatus, on: boolean, signal: AbortSignal) {
        return this.set(s, {key: Field.POWER, value: on ? Power.ON : Power.OFF}, next => next.on === on, signal);
    }

    private async level(s: AirStatus, level: number, signal: AbortSignal) {
        const command = speedCommand(level);
        if (!command) throw this.unavailable();
        const mode = command.key === Field.MODE ? command.value : Mode.DISABLED;
        return this.set(s, command, next => next.on && next.mode === mode && next.level === level, signal);
    }

    private setSpeed(value: CharacteristicValue) {
        const level = this.step(value, SPEED_STEP);
        return this.change(async (before, signal) => {
            if (level === 0) return this.power(before, false, signal);
            const on = await this.power(before, true, signal);
            return this.level(on, level, signal);
        });
    }

    private setMode(value: CharacteristicValue) {
        const {AUTO, MANUAL} = this.api.hap.Characteristic.TargetAirPurifierState;
        if (value !== AUTO && value !== MANUAL) throw this.invalid();
        return this.change(async (s, signal) => {
            if (!s.on) throw this.unavailable();
            if (value === AUTO) {
                return this.set(s, {key: Field.MODE, value: Mode.AUTO_DRIVING},
                    next => next.on && next.mode === Mode.AUTO_DRIVING, signal);
            }
            if (s.mode !== Mode.AUTO_DRIVING) return s;
            if (!s.level) throw this.unavailable();
            return this.level(s, s.level, signal);
        });
    }

    private async light(before: AirStatus, on: boolean, signal: AbortSignal, requireBrightness = false) {
        const supportsChange = (state: AirStatus) => state.light !== undefined &&
            (!requireBrightness || state.brightness !== undefined);
        if (!supportsChange(before)) throw this.unavailable();
        if (!before.on && !on) return before;
        const s = await this.power(before, true, signal);
        if (!supportsChange(s)) throw this.unavailable();
        return this.set(s, {key: Field.LIGHT, value: on ? Light.ON : Light.OFF},
            next => next.on && next.light === on, signal);
    }

    private setBrightness(value: CharacteristicValue) {
        const level = this.step(value, BRIGHTNESS_STEP);
        return this.change(async (before, signal) => {
            const s = await this.light(before, level !== 0, signal, true);
            if (!level) return s;
            if (s.brightness === undefined) throw this.unavailable();
            const brightness = (["1", "2", "3"] as const)[level - 1];
            return this.set(s, {key: Field.LIGHT_BRIGHTNESS, value: brightness},
                next => next.on && next.light === true && next.brightness === level, signal);
        });
    }

    private step(value: CharacteristicValue, unit: number) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) throw this.invalid();
        return value === 0 ? 0 : Math.max(1, Math.round(value / unit));
    }
}
