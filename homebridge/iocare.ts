import {CowayId} from "./auth/coway-id";
import {IOCARE, success} from "./auth/http";
import type {DiscoveryStatus} from "./auth/store";

const PLACES = IOCARE + "/api/v1/com/places";
const PAGE_SIZE = 20;
const MAX_PLACE_PAGES = 5;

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

export class IoCareDiscovery {
    constructor(private readonly auth: CowayId, private readonly clientId: string, private readonly region: "KOR") {}

    private async get(url: string, pairing: string) {
        const session = await this.auth.authorized(this.clientId, pairing);
        let reply = await this.auth.request(url, {bearer: session.access, region: this.region});
        if (reply.status === 401) {
            const fresh = await this.auth.authorized(this.clientId, pairing, session.revision);
            reply = await this.auth.request(url, {bearer: fresh.access, region: this.region});
        }
        await this.auth.current(this.clientId, pairing);
        return success(reply);
    }

    async inspect(pairing: string): Promise<DiscoveryStatus> {
        if (this.region !== "KOR") throw new Error("Unsupported IoCare region");
        const places = new Map<number, number>();
        let expectedTotal: number | undefined;
        let expectedLimit: number | undefined;
        for (let index = 1; index <= MAX_PLACE_PAGES; index++) {
            const query = new URLSearchParams({
                countryCode: "KR", langCd: "ko", timezoneId: "Asia/Seoul",
                pageIndex: String(index), pageSize: String(PAGE_SIZE)
            });
            const page = parsePage(await this.get(PLACES + "?" + query, pairing), index, "places");
            if (page.pages > MAX_PLACE_PAGES || (index > 1 &&
                (page.total !== expectedTotal || page.limit !== expectedLimit))) return "incomplete";
            expectedTotal = page.total;
            expectedLimit = page.limit;
            for (const place of page.content) {
                if (!count(place?.placeId) || !place.placeId || !count(place.deviceCnt) ||
                    place.region !== "KOR" || place.countryCode !== "KR" || place.timezoneId !== "Asia/Seoul" ||
                    places.has(place.placeId)) return "incomplete";
                places.set(place.placeId, place.deviceCnt);
            }
            if (index >= page.pages) break;
        }
        if (!places.size) return "no_places";

        // Only an empty device list is understood. Stop at the first nonempty
        // page without interpreting device fields or attempting state/control calls.
        for (const [placeId, reported] of places) {
            const url = PLACES + "/" + placeId + "/devices?pageIndex=1&pageSize=" + PAGE_SIZE;
            const page = parsePage(await this.get(url, pairing), 1, "devices");
            if (page.total !== reported) return "incomplete";
            if (page.content.length) return "unmapped";
        }
        return "empty";
    }
}
