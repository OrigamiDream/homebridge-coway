import {CowayId, refreshExpired} from "./auth/coway-id";
import {IOCARE, Reconnect, success} from "./auth/http";
import type {DiscoveryStatus} from "./auth/store";
import {Control, IoCareProfile, resolveProfile} from "./accessories/iocare-profiles";

const PLACES = IOCARE + "/api/v1/com/places";
const PAGE_SIZE = 20;
const MAX_PAGES = 5;

function count(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// The first device page can use a specific no-content envelope instead of S1000.
// Other business errors must never become an empty inventory.
function parsePage(body: any, index: number, route: "places" | "devices") {
    const {content, page} = body?.data ?? {};
    const noDevices = route === "devices" && index === 1 && body?.code === "E9000" &&
        body.message === "No Content" && Array.isArray(content) && content.length === 0 &&
        ["total_record", "total_page", "limit", "page", "prev_page", "next_page"]
            .every(field => page?.[field] === 0);
    if ((body?.code !== "S1000" && !noDevices) || !Array.isArray(content) || !page ||
        !count(page.total_record) || !count(page.total_page) || !count(page.page) || !count(page.limit)) {
        throw new Error("Unsupported IoCare response");
    }
    const {total_record: total, total_page: pages, limit} = page;
    if (total === 0) {
        if (index !== 1 || content.length || pages > 1 || page.page > 1 || limit > PAGE_SIZE) {
            throw new Error("Inconsistent empty page");
        }
    } else if (page.page !== index || !limit || limit > PAGE_SIZE || pages !== Math.ceil(total / limit) ||
        index > pages || content.length !== Math.min(limit, total - (index - 1) * limit)) {
        throw new Error("Inconsistent IoCare page");
    }
    return {content, total, pages, limit};
}

export interface IoCareDevice {
    serial: string;
    placeId: number;
    name: string;
    model: string;
    profile: IoCareProfile;
}

interface Inventory {
    status: DiscoveryStatus;
    devices: IoCareDevice[];
}

function supported(row: any, placeId: number): IoCareDevice | undefined {
    if (row?.placeId !== placeId || !count(row.dvcSeq) || !row.dvcSeq ||
        typeof row.deviceSerial !== "string" || !/^[A-Z0-9]{18}$/.test(row.deviceSerial) ||
        (row.isExternalPlatform !== null && row.isExternalPlatform !== false)) return;
    const profile = resolveProfile(row.familyId, row.categoryCode);
    if (!profile) return;
    const model = (typeof row.productModel === "string" && row.productModel.trim()) || profile.defaultModel;
    const name = (typeof row.dvcNick === "string" && row.dvcNick.trim()) || "Coway " + model;
    return {serial: row.deviceSerial, placeId, name, model, profile};
}

export class IoCareClient {
    constructor(private readonly auth: CowayId, private readonly clientId: string, private readonly region: "KOR") {}

    async checkPairing(pairing: string) {
        if (refreshExpired(await this.auth.current(this.clientId, pairing))) throw new Reconnect();
    }

    private async request(url: string, pairing: string, signal?: AbortSignal, command?: Control) {
        signal?.throwIfAborted();
        const session = await this.auth.authorized(this.clientId, pairing);
        signal?.throwIfAborted();
        let reply = await this.auth.request(url, {bearer: session.access, region: this.region, signal, command});
        // A POST may already have reached the purifier. Never replay it.
        if (!command && reply.status === 401 && !url.endsWith("/sensor")) {
            const fresh = await this.auth.authorized(this.clientId, pairing, session.revision);
            signal?.throwIfAborted();
            reply = await this.auth.request(url, {bearer: fresh.access, region: this.region, signal});
        }
        await this.checkPairing(pairing);
        signal?.throwIfAborted();
        if (command && (reply.status === 204 || reply.status === 200) && reply.body === undefined) return;
        const body = success(reply);
        // A successful HTTP response can still carry an appliance error and stale attributes.
        // Reject these on both the preflight and confirmation reads as well as the write.
        if (body.header?.error_code || body.data?.header?.error_code || body.error) {
            throw new Error("IoCare request failed");
        }
        return body;
    }

    async readStatus(device: IoCareDevice, pairing: string, signal: AbortSignal): Promise<unknown> {
        const base = IOCARE + "/api/v1/com/devices/" + device.serial;
        const connection = await this.request(base + "/connection", pairing, signal);
        if (connection.code !== "S1000" || connection.data?.isConnection !== true) {
            throw new Error("Purifier unavailable");
        }
        const status = await this.request(base + "/status", pairing, signal);
        if (status.code !== "S1000") throw new Error("Purifier status unavailable");
        return status.data?.statusInfo?.attributes;
    }

    async readSensors(device: IoCareDevice, pairing: string, signal: AbortSignal): Promise<unknown> {
        // The optional sensor endpoint can be unavailable to an otherwise valid
        // pairing. Keep its timeout and authorization failures local to this read.
        const url = IOCARE + "/api/v1/com/devices/" + device.serial + "/sensor";
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
        const reply = await this.request(url, pairing, deadline).catch(async () => {
            signal.throwIfAborted();
            await this.checkPairing(pairing);
        });
        return reply?.code === "S1000" ? reply.data?.sensorInfo?.attributes : undefined;
    }

    async control(device: IoCareDevice, pairing: string, setting: unknown, signal: AbortSignal) {
        // The caller supplies a setting. Only the discovered profile selects the encoder.
        const command = {deviceType: device.profile.deviceType, setting};
        const url = PLACES + "/" + device.placeId + "/devices/" + device.serial + "/control-status";
        const body = await this.request(url, pairing, signal, command);
        // Even an accepted command needs a separate, matching status read.
        if (body !== undefined && body.code !== "S1000") throw new Error("Purifier rejected command");
    }

    async inspect(pairing: string): Promise<Inventory> {
        if (this.region !== "KOR") throw new Error("Unsupported IoCare region");
        const incomplete: Inventory = {status: "incomplete", devices: []};
        const places = new Map<number, number>();
        let expectedTotal: number | undefined;
        let expectedLimit: number | undefined;
        for (let index = 1; index <= MAX_PAGES; index++) {
            const query = new URLSearchParams({
                countryCode: "KR", langCd: "ko", timezoneId: "Asia/Seoul",
                pageIndex: String(index), pageSize: String(PAGE_SIZE)
            });
            const page = parsePage(await this.request(PLACES + "?" + query, pairing), index, "places");
            if (page.pages > MAX_PAGES || (index > 1 &&
                (page.total !== expectedTotal || page.limit !== expectedLimit))) return incomplete;
            expectedTotal = page.total;
            expectedLimit = page.limit;
            for (const place of page.content) {
                if (!count(place?.placeId) || !place.placeId || !count(place.deviceCnt) ||
                    place.region !== "KOR" || place.countryCode !== "KR" || place.timezoneId !== "Asia/Seoul" ||
                    places.has(place.placeId)) return incomplete;
                places.set(place.placeId, place.deviceCnt);
            }
            if (index >= page.pages) break;
        }
        if (!places.size) return {status: "no_places", devices: []};

        const devices: IoCareDevice[] = [];
        const serials = new Set<string>();
        let found = false;
        for (const [placeId, reported] of places) {
            let limit: number | undefined;
            for (let index = 1; index <= MAX_PAGES; index++) {
                const url = PLACES + "/" + placeId + "/devices?pageIndex=" + index + "&pageSize=" + PAGE_SIZE;
                const page = parsePage(await this.request(url, pairing), index, "devices");
                if (page.total !== reported || page.pages > MAX_PAGES ||
                    (limit !== undefined && page.limit !== limit)) return incomplete;
                limit = page.limit;
                for (const row of page.content) {
                    found = true;
                    if (typeof row?.deviceSerial === "string") {
                        if (serials.has(row.deviceSerial)) return incomplete;
                        serials.add(row.deviceSerial);
                    }
                    const device = supported(row, placeId);
                    if (device) devices.push(device);
                }
                if (index >= page.pages) break;
            }
        }
        if (!devices.length) return {status: found ? "unmapped" : "empty", devices};
        const first = devices[0].profile.discoveryStatus;
        const mixed = devices.some(device => device.profile.discoveryStatus !== first);
        return {status: mixed ? "mixed" : first, devices};
    }
}
