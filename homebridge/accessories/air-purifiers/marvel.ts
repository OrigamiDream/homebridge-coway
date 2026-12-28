import {DeviceType} from "../../enumerations";
import type {API} from "homebridge";
import {FanSpeed, Field, Mode, Light, Power} from "./enumerations";
import type {IndoorAirQuality} from "./interfaces";

export const BRIGHTNESS_STEP = 100 / 3;
export const SPEED_STEP = 100 / 6;

// Only the three middle levels directly select a fan speed. The other
// settings are presets and have to be written to the mode register.
const speeds = [
    {key: Field.MODE, value: Mode.SILENT},
    {key: Field.FAN_SPEED, value: FanSpeed.WEAK},
    {key: Field.FAN_SPEED, value: FanSpeed.MEDIUM},
    {key: Field.FAN_SPEED, value: FanSpeed.STRONG},
    {key: Field.MODE, value: Mode.TURBO},
    {key: Field.MODE, value: Mode.MY_PET}
] as const;

export type AirCommand = typeof speeds[number] |
    {key: Field.POWER; value: Power} |
    {key: Field.MODE; value: Mode.AUTO_DRIVING} |
    {key: Field.LIGHT; value: Light} |
    {key: Field.LIGHT_BRIGHTNESS; value: "1" | "2" | "3"};

export function speedCommand(level: number): typeof speeds[number] | undefined {
    return speeds[level - 1];
}

export function fanLevel(speed: FanSpeed) {
    return speed === FanSpeed.SHUTDOWN ? 0 : Object.values(FanSpeed).indexOf(speed) + 1;
}

export function particulateQuality(api: API, air: IndoorAirQuality) {
    const {AirQuality} = api.hap.Characteristic;
    function grade(value: number | undefined, thresholds: number[]) {
        if (value === undefined || !Number.isFinite(value) || value < 0) return AirQuality.UNKNOWN;
        if (value <= thresholds[0]) return AirQuality.EXCELLENT;
        if (value <= thresholds[1]) return AirQuality.GOOD;
        if (value <= thresholds[2]) return AirQuality.FAIR;
        if (value <= thresholds[3]) return AirQuality.INFERIOR;
        return AirQuality.POOR;
    }
    return Math.max(grade(air.pm10Density, [10, 30, 80, 150]), grade(air.pm25Density, [5, 15, 35, 75]));
}

export const airProfile = {
    familyId: "01",
    categoryCode: 1,
    deviceType: DeviceType.MARVEL_AIR_PURIFIER,
    defaultModel: "Air Purifier",
    bindingPrefix: "air:",
    discoveryStatus: "air",
    encode: encodeAir
} as const;

function encodeAir(command: unknown) {
    if (!command || typeof command !== "object" || !("key" in command) || !("value" in command) ||
        typeof command.key !== "string" || typeof command.value !== "string") throw new Error("Invalid air purifier command");
    const {key, value} = command;
    const valid = speeds.some(s => s.key === key && s.value === value) ||
        (key === Field.POWER && (value === Power.ON || value === Power.OFF)) ||
        (key === Field.MODE && value === Mode.AUTO_DRIVING) ||
        (key === Field.LIGHT && (value === Light.ON || value === Light.OFF)) ||
        (key === Field.LIGHT_BRIGHTNESS && ["1", "2", "3"].includes(value));
    if (!valid) throw new Error("Invalid air purifier command");
    return {[key]: value};
}

export interface AirStatus {
    on: boolean;
    mode: Mode;
    level: number;
    light?: boolean;
    brightness?: number;
    grade?: number;
}

function register(value: unknown) {
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) return value;
}

export function decodeAir(attributes: unknown): AirStatus {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) throw new Error("Missing air status");
    const field = (key: string) => register((attributes as Record<string, unknown>)[key]);
    const power = field(Field.POWER);
    if (power !== Power.ON && power !== Power.OFF) throw new Error("Unknown power state");
    const on = power === Power.ON;
    const mode = Object.values(Mode).find(m => m === field(Field.MODE));
    const speed = Object.values(FanSpeed).find(s => s === field(Field.FAN_SPEED));
    if (mode === undefined || speed === undefined) throw new Error("Unknown air purifier controls");
    const light = field(Field.LIGHT);
    const brightness = Number(field(Field.LIGHT_BRIGHTNESS));
    const grade = [Number(field("000E")), Number(field(Field.AIR_QUALITY))].find(n => n >= 1 && n <= 4);
    let level = fanLevel(speed);
    if (!on || speed === FanSpeed.SHUTDOWN) level = 0;
    else if (mode === Mode.SILENT) level = 1;
    else if (mode === Mode.TURBO) level = 5;
    else if (mode === Mode.MY_PET) level = 6;
    return {
        on, mode, level, grade,
        light: light === Light.ON ? true : light === Light.OFF ? false : undefined,
        brightness: brightness >= 0 && brightness <= 3 ? brightness : undefined
    };
}

// Sensor and control codes occupy separate namespaces. Only use readings
// with known units. A missing channel never supplies an artificial zero.
export function decodeSensors(attributes: unknown): IndoorAirQuality {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) return {};
    const sensor = attributes as Record<string, unknown>;
    function read(min: number, max: number, ...keys: string[]) {
        for (const key of keys) {
            const raw = sensor[key];
            if (typeof raw !== "number" && !(typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw))) continue;
            const n = Number(raw);
            if (Number.isFinite(n) && n >= min && n <= max) return n;
        }
    }
    return {
        pm25Density: read(0, 1000, "0001", "PM25_IDX", "dustpm25"),
        pm10Density: read(0, 1000, "0002", "PM10_IDX", "dustpm10"),
        vocDensity: read(0, 1000, "vocDensity", "vocs"),
        temperature: read(-100, 100, "temperature"),
        humidity: read(0, 100, "humidity")
    };
}
