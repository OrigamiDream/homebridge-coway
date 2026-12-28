import {DeviceType} from "../../enumerations";
import {ColdWaterLock, Field, HotWaterLock} from "./enumerations";

export type WaterLock = "cold" | "hot";
export type LockState = Record<WaterLock, boolean>;
export type LockCommand = {channel: WaterLock; secured: boolean};

export const waterProfile = {
    familyId: "02",
    categoryCode: 2,
    deviceType: DeviceType.DRIVER_WATER_PURIFIER,
    defaultModel: "Water Purifier",
    // The initial water driver used an unprefixed account/serial binding.
    bindingPrefix: "",
    discoveryStatus: "supported",
    encode: encodeLock
} as const;

// Cooling disabled and hot water locked use different encodings.
// IoCare+ returns numbers in statusInfo and takes strings in control-status.
const registers = {
    cold: {field: Field.COLD_WATER_LOCK, values: ColdWaterLock},
    hot: {field: Field.HOT_WATER_LOCK, values: HotWaterLock}
};

function encodeLock(command: unknown) {
    if (!command || typeof command !== "object" || !("channel" in command) || !("secured" in command) ||
        (command.channel !== "cold" && command.channel !== "hot") ||
        typeof command.secured !== "boolean") throw new Error("Invalid lock command");
    const {field, values} = registers[command.channel];
    return {[field]: command.secured ? values.LOCKED : values.UNLOCKED};
}

export function decodeLocks(attributes: unknown): LockState {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) throw new Error("Missing lock state");
    const read = (channel: WaterLock) => {
        const {field, values} = registers[channel];
        const value = (attributes as Record<string, unknown>)[field];
        if (value === Number(values.LOCKED) || value === values.LOCKED) return true;
        if (value === Number(values.UNLOCKED) || value === values.UNLOCKED) return false;
        throw new Error("Unknown lock state");
    };
    return {cold: read("cold"), hot: read("hot")};
}
