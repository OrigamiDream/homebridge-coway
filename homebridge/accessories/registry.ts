import {DeviceType} from "../enumerations";
import {IoCareAirPurifier} from "./air-purifiers/iocare-air-purifier";
import {MarvelAirPurifier} from "./air-purifiers/marvel-air-purifier";
import {DriverWaterPurifier} from "./water-purifiers/driver-water-purifier";
import {IoCareWaterPurifier} from "./water-purifiers/iocare-water-purifier";

// Both APIs use the same device types for HomeKit and legacy cache migration.
export const accessoryRegistry = {
    [DeviceType.DRIVER_WATER_PURIFIER]: {legacy: DriverWaterPurifier, iocare: IoCareWaterPurifier},
    [DeviceType.MARVEL_AIR_PURIFIER]: {legacy: MarvelAirPurifier, iocare: IoCareAirPurifier}
};

export type IoCareAccessory = InstanceType<typeof accessoryRegistry[DeviceType]["iocare"]>;
