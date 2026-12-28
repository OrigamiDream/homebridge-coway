import {IoCarePurifier} from "../iocare-purifier";
import type {API, CharacteristicValue, PlatformAccessory, Service} from "homebridge";
import type {IoCareClient, IoCareDevice} from "../../iocare";
import {decodeLocks, LockCommand, LockState, WaterLock} from "./iocare-locks";

export class IoCareWaterPurifier extends IoCarePurifier<LockState, LockCommand> {
    private readonly locks: Record<WaterLock, Service>;

    constructor(api: API, client: IoCareClient, device: IoCareDevice, pairing: string, accessory: PlatformAccessory) {
        super(api, client, device, pairing, accessory);
        const {Service, Characteristic} = api.hap;
        // The legacy Valve inferred active dispensing from a volume that can
        // remain nonzero at rest. IoCare+ does not provide a verified flow signal.
        const valve = accessory.getService(Service.Valve);
        if (valve) accessory.removeService(valve);

        const bind = (channel: WaterLock, name: string) => {
            const service = accessory.getServiceById(Service.LockMechanism, channel) ??
                accessory.addService(new Service.LockMechanism(name, channel));
            service.getCharacteristic(Characteristic.LockCurrentState)
                .onGet(async () => (await this.current())[channel] ?
                    Characteristic.LockCurrentState.SECURED : Characteristic.LockCurrentState.UNSECURED);
            service.getCharacteristic(Characteristic.LockTargetState)
                .onGet(async () => (await this.current())[channel] ?
                    Characteristic.LockTargetState.SECURED : Characteristic.LockTargetState.UNSECURED)
                .onSet(value => this.write(channel, value));
            return service;
        };
        this.locks = {cold: bind("cold", "Cold Water"), hot: bind("hot", "Hot Water")};
    }

    protected async readStatus(signal: AbortSignal) {
        return decodeLocks(await this.client.readStatus(this.device, this.pairing, signal));
    }

    protected update(state?: LockState) {
        const {LockCurrentState, LockTargetState} = this.api.hap.Characteristic;
        for (const channel of ["cold", "hot"] as const) {
            const service = this.locks[channel];
            service.getCharacteristic(LockCurrentState).updateValue(!state ? this.unavailable() :
                state[channel] ? LockCurrentState.SECURED : LockCurrentState.UNSECURED);
            service.getCharacteristic(LockTargetState).updateValue(!state ? this.unavailable() :
                state[channel] ? LockTargetState.SECURED : LockTargetState.UNSECURED);
        }
    }

    private async write(channel: WaterLock, value: CharacteristicValue) {
        const {LockTargetState} = this.api.hap.Characteristic;
        if (value !== LockTargetState.SECURED && value !== LockTargetState.UNSECURED) throw this.invalid();
        const secured = value === LockTargetState.SECURED;
        await this.change(async (before, signal) => {
            if (before[channel] === secured) return before;
            return this.confirm({channel, secured}, state => state[channel] === secured, signal);
        });
    }
}
