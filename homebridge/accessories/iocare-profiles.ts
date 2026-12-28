import {airProfile} from "./air-purifiers/marvel";
import {waterProfile} from "./water-purifiers/iocare-locks";

// IoCare+ identifies the device family separately from the product variant.
// Only the family and category select the protocol. The model is display data.
const profiles = [airProfile, waterProfile] as const;
export type IoCareProfile = typeof profiles[number];

export function resolveProfile(familyId: unknown, categoryCode: unknown) {
    return profiles.find(profile => profile.familyId === familyId && profile.categoryCode === categoryCode);
}

export interface Control {
    deviceType: IoCareProfile["deviceType"];
    setting: unknown;
}

// Resolve the encoder here too so HTTP never accepts arbitrary register maps.
export function encodeControl(command: Control) {
    const profile = profiles.find(p => p.deviceType === command?.deviceType);
    if (!profile) throw new Error("Invalid IoCare command");
    return {attributes: profile.encode(command.setting), isMultiControl: false, refreshFlag: false};
}
