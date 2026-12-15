import {CowayId} from "./auth/coway-id";
import {IOCARE, success} from "./auth/http";

const PLACES = IOCARE + "/api/v1/com/places";

// The guide names the routes but does not specify response envelopes, pagination,
// or whether deviceId is the legacy barcode. Collect only diagnostic candidates.
// Even a complete overlap cannot authorize migration, removal or commands.
function candidateIds(body: any, key: "placeId" | "deviceId"): string[] {
    const rows = Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(rows)) throw new Error("Unknown IoCare envelope");
    return rows.map(row => {
        const id = row?.[key];
        if (typeof id !== "string" || !id || id === "." || id === ".." || /[\/\\?#%]/.test(id)) {
            throw new Error("Unknown IoCare identifier");
        }
        return id;
    });
}

export class IoCareDiscovery {
    constructor(private readonly auth: CowayId, private readonly clientId: string) {}

    private async get(url: string, pairing: string) {
        const session = await this.auth.authorized(this.clientId, pairing);
        let reply = await this.auth.request(url, {bearer: session.access});
        if (reply.status === 401) {
            const fresh = await this.auth.authorized(this.clientId, pairing, session.revision);
            reply = await this.auth.request(url, {bearer: fresh.access});
        }
        await this.auth.current(this.clientId, pairing);
        return success(reply);
    }

    async inspect(cached: readonly string[]) {
        const {pairing} = await this.auth.current(this.clientId);
        const places = candidateIds(await this.get(PLACES, pairing), "placeId");
        const devices = new Set<string>();
        for (const place of new Set(places)) {
            const url = PLACES + "/" + encodeURIComponent(place) + "/devices";
            const rows = candidateIds(await this.get(url, pairing), "deviceId");
            rows.forEach(id => devices.add(id));
        }
        return {candidates: devices.size, overlap: cached.filter(id => devices.has(id)).length};
    }
}
