import {setTimeout as sleep} from "node:timers/promises";
import type {API, PlatformAccessory} from "homebridge";
import type {IoCareClient, IoCareDevice} from "../iocare";

export abstract class IoCarePurifier<State, Setting> {
    private readonly lifetime = new AbortController();
    private queue = Promise.resolve();
    private state?: State;
    private updated = 0;

    constructor(protected readonly api: API, protected readonly client: IoCareClient,
                readonly device: IoCareDevice, protected readonly pairing: string, protected readonly accessory: PlatformAccessory) {
        const {Service, Characteristic} = api.hap;
        accessory.getService(Service.AccessoryInformation)!
            .setCharacteristic(Characteristic.Manufacturer, "Coway")
            .setCharacteristic(Characteristic.Model, device.model)
            .setCharacteristic(Characteristic.SerialNumber, device.serial);
    }

    protected abstract readStatus(signal: AbortSignal): Promise<State>;
    protected abstract update(state?: State): void;

    protected unavailable() {
        return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    protected invalid() {
        return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }

    protected async current() {
        // Sign-out and re-pairing can happen in the separate settings process.
        await this.client.checkPairing(this.pairing).catch(() => { throw this.unavailable(); });
        if (!this.state || this.lifetime.signal.aborted || Date.now() - this.updated > 75000) {
            throw this.unavailable();
        }
        return this.state;
    }

    private publish(state?: State) {
        this.state = state;
        this.updated = Date.now();
        this.update(state);
    }

    // Serialize polling and commands per device. Queued writes share the
    // HomeKit deadline so they cannot reach the appliance after expiring.
    private run(action: (signal: AbortSignal) => Promise<State>) {
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(7000)]);
        const pending = this.queue.then(async () => {
            signal.throwIfAborted();
            const next = await action(signal);
            signal.throwIfAborted();
            this.publish(next);
        });
        this.queue = pending.catch(() => {
            if (!this.lifetime.signal.aborted) this.publish();
        });
        return pending;
    }

    protected poll(signal: AbortSignal) {
        return this.readStatus(signal);
    }

    async refresh() {
        await this.run(signal => this.poll(signal)).catch(() => {
            // run marks only this device unavailable until the next good poll.
        });
    }

    protected async change(apply: (before: State, signal: AbortSignal) => Promise<State>) {
        try {
            await this.run(async signal => apply(await this.readStatus(signal), signal));
        } catch {
            throw this.unavailable();
        }
    }

    protected async confirm(setting: Setting, matches: (state: State) => boolean, signal: AbortSignal) {
        await this.client.control(this.device, this.pairing, setting, signal);
        // Acknowledgement alone does not mean the appliance changed.
        for (const delay of [0, 400, 1000, 1600]) {
            if (delay) await sleep(delay, undefined, {signal});
            const observed = await this.readStatus(signal);
            if (matches(observed)) return observed;
        }
        throw this.unavailable();
    }

    stop() {
        this.lifetime.abort();
        this.publish();
    }
}
