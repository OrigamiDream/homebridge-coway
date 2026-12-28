import {request} from "node:https";
import {Control, encodeControl} from "../accessories/iocare-profiles";

export const PROVIDER_ORIGIN = "https://id.coway.com";
export const DISCOVERY_URL = PROVIDER_ORIGIN + "/r2/authorization/.well-known/openid-configuration";
export const IOCARE = "https://iocare.iotsvc.coway.com";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface Reply {
    status: number;
    body: any;
}

export type Send = (url: string, options?: {
    form?: Record<string, string>;
    bearer?: string;
    region?: "KOR";
    command?: Control;
    signal?: AbortSignal;
}) => Promise<Reply>;

export class TransportError extends Error {}
export class Reconnect extends Error {}

export function providerUrl(value: unknown): string {
    if (typeof value !== "string") throw new Error("Missing provider URL");
    const url = new URL(value);
    if (url.origin !== PROVIDER_ORIGIN || url.username || url.password || url.hash) {
        throw new Error("Unsafe provider URL");
    }
    return url.href;
}

// Never follow redirects, attach ambient credentials, or propagate HTTP errors with request data.
export const send: Send = (target, {form, bearer, region, command, signal} = {}) => {
    const url = new URL(target);
    if (bearer !== undefined || region !== undefined || command !== undefined) {
        const listing = /^\/api\/v1\/com\/places(?:\/([1-9]\d*)\/devices)?$/.exec(url.pathname);
        const status = /^\/api\/v1\/com\/devices\/[A-Z0-9]{18}\/(?:connection|status|sensor)$/.test(url.pathname);
        const control = /^\/api\/v1\/com\/places\/([1-9]\d*)\/devices\/[A-Z0-9]{18}\/control-status$/.exec(url.pathname);
        const place = listing?.[1] ?? control?.[1];
        if (!bearer || form !== undefined || region !== "KOR" || url.origin !== IOCARE ||
            (command === undefined ? !listing && !status : !control) || (!listing && url.search) ||
            (place && !Number.isSafeInteger(Number(place))) || url.username || url.password || url.hash) {
            throw new Error("Invalid IoCare request");
        }
    } else {
        providerUrl(target);
    }
    const data = command !== undefined ? JSON.stringify(encodeControl(command)) : form && new URLSearchParams(form).toString();
    const headers: Record<string, string> = {Accept: "application/json"};
    if (form) headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (command) headers["Content-Type"] = "application/json";
    if (bearer && region === "KOR") {
        headers.Authorization = "Bearer " + bearer;
        headers.region = "KOR";
        headers["Accept-Language"] = "ko-KR";
    }

    return new Promise((resolve, reject) => {
        const fail = () => reject(new TransportError());
        const req = request(url, {
            method: form || command ? "POST" : "GET", headers, signal,
            rejectUnauthorized: true, minVersion: "TLSv1.2"
        }, res => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("error", fail);
            res.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > 2_000_000) req.destroy(new Error("Response too large"));
                else chunks.push(chunk);
            });
            res.on("end", () => {
                let body;
                try {
                    body = JSON.parse(Buffer.concat(chunks).toString());
                } catch {
                    // Some successful writes and revocations have an empty response.
                    if (command && size) return fail();
                }
                resolve({status: res.statusCode || 0, body});
            });
        });
        const timer = setTimeout(() => req.destroy(new TransportError()), 15000);
        req.on("close", () => clearTimeout(timer));
        req.on("error", fail);
        req.end(data);
    });
};

export function success(reply: Reply): any {
    if (reply.status === 429 || reply.status >= 500) throw new TransportError();
    if (reply.status !== 200 || !reply.body || typeof reply.body !== "object") {
        throw new Error("Unexpected response");
    }
    return reply.body;
}
