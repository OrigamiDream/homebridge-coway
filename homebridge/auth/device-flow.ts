import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {toDataURL} from "qrcode";
import {CowayId, refreshExpired, required, seconds} from "./coway-id";
import {DEVICE_GRANT, providerUrl, Reply, success, TransportError} from "./http";
import {DiscoveryStatus, validClient} from "./store";

type Phase = "idle" | "starting" | "pending" | "connected" | "cancelled" | "expired" | "denied" |
    "invalid_client" | "invalid_grant" | "reconnect" | "wrong_account" | "other_client" | "error";

type ErrorStage = "discovery" | "authorization" | "polling" | "verification" | "storage";

interface Progress {
    phase: Phase;
    stage?: ErrorStage;
    discovery?: DiscoveryStatus;
    verificationUri?: string;
    userCode?: string;
    qr?: string;
    expiresAt?: number;
}

interface Flow {
    id: string;
    clientId: string;
    controller: AbortController;
    commit?: Promise<void>;
    progress: Progress;
}

function failure(reply: Reply): Phase {
    switch (reply.body?.error) {
        case "access_denied": return "denied";
        case "expired_token": return "expired";
        case "invalid_client": return "invalid_client";
        case "invalid_grant": return "invalid_grant";
        default: return "error";
    }
}

const wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, {signal});

// The ephemeral UI process owns polling. The device code never leaves run().
// Only the attempt identifier survives on disk, fencing off stale UI processes.
export class DeviceFlow {
    private flow?: Flow;

    constructor(private readonly id: CowayId, private readonly pause = wait) {}

    async status(clientId: string): Promise<Progress & {paired: boolean; bound: boolean}> {
        const flow = this.flow;
        // During the atomic rename the new state can become visible before the
        // writer releases the lock. Wait for the final outcome before reporting it.
        if (flow?.commit) await flow.commit;
        const progress = flow?.progress;
        const state = await this.id.store.read();
        if (flow !== this.flow || progress !== flow?.progress) return this.status(clientId);
        const session = state?.session;
        const bound = state?.binding?.clientId === clientId;
        const paired = !!(bound && session && !refreshExpired(session));
        if (flow?.clientId === clientId && flow.progress.phase !== "connected") {
            if (!flow.commit && ["starting", "pending"].includes(flow.progress.phase) && state?.pending !== flow.id) {
                flow.controller.abort();
                flow.progress = {phase: "cancelled"};
            }
            return {...flow.progress, paired, bound};
        }
        const phase: Phase = paired ? "connected" : bound ? "reconnect" :
            state?.binding ? "other_client" : "idle";
        return {phase, paired, bound, ...(paired && session?.discovery ? {discovery: session.discovery} : {})};
    }

    async start(clientId: string) {
        if (!validClient(clientId)) return {phase: "invalid_client"};
        await this.flow?.commit;
        this.flow?.controller.abort();
        const flow: Flow = {
            id: randomUUID(), clientId, controller: new AbortController(), progress: {phase: "starting"}
        };
        this.flow = flow;
        const deviceId = await this.id.store.update(state => {
            if (flow.controller.signal.aborted || (state.binding && state.binding.clientId !== clientId)) return;
            state.pending = flow.id;
            return state.deviceId;
        });
        if (!deviceId) flow.progress = {phase: "other_client"};
        else void this.run(flow, deviceId);
        return this.status(clientId);
    }

    async cancel(clientId: string) {
        const flow = this.flow;
        await flow?.commit;
        if (flow?.clientId === clientId && ["starting", "pending"].includes(flow.progress.phase)) {
            flow.controller.abort();
            flow.progress = {phase: "cancelled"};
            await this.id.store.update(state => {
                if (state.pending === flow.id) delete state.pending;
            });
        }
        return this.status(clientId);
    }

    async signOut(clientId: string) {
        await this.cancel(clientId);
        await this.id.signOut(clientId);
        if (this.flow?.clientId === clientId) this.flow = undefined;
        return this.status(clientId);
    }

    private async run(flow: Flow, deviceId: string) {
        const {signal} = flow.controller;
        let stage: ErrorStage = "discovery";
        const finish = (phase: Phase) => {
            if (!signal.aborted) flow.progress = phase === "error" ? {phase, stage} : {phase};
        };
        let deadline: NodeJS.Timeout | undefined;
        try {
            const endpoints = await this.id.discover(signal);
            if (signal.aborted) return;
            stage = "authorization";
            const start = await this.id.request(endpoints.authorize, {signal, form: {
                client_id: flow.clientId, scope: "openid offline_access device",
                device_id: deviceId, device_name: "Homebridge Coway"
            }});
            if (start.status !== 200) return finish(failure(start));
            const data = success(start);
            const deviceCode = required(data.device_code);
            const lifetime = seconds(data.expires_in);
            if (lifetime > 2147483647) return finish("error");
            const expiresAt = Date.now() + lifetime;
            deadline = setTimeout(() => {
                finish("expired");
                flow.controller.abort();
            }, lifetime);
            let interval = seconds(data.interval === undefined ? 5 : data.interval);
            const verificationUri = providerUrl(data.verification_uri);
            const userCode = required(data.user_code);
            const complete = data.verification_uri_complete && providerUrl(data.verification_uri_complete);
            if (userCode === deviceCode || verificationUri.includes(deviceCode) || complete?.includes(deviceCode)) {
                return finish("error");
            }
            const qr = complete ? await toDataURL(complete, {width: 224}).catch(() => undefined) : undefined;
            if (signal.aborted) return;
            flow.progress = {phase: "pending", userCode, verificationUri, qr, expiresAt};
            let delay = interval;
            while (!signal.aborted && Date.now() < expiresAt) {
                await this.pause(Math.min(delay, expiresAt - Date.now()), signal);
                if (signal.aborted || Date.now() >= expiresAt) break;
                stage = "storage";
                if ((await this.id.store.read())?.pending !== flow.id) return finish("cancelled");
                stage = "polling";
                let reply: Reply;
                try {
                    reply = await this.id.request(endpoints.token, {signal, form: {
                        grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: flow.clientId
                    }});
                    if ((reply.status === 429 && reply.body?.error !== "slow_down") || reply.status >= 500) {
                        throw new TransportError();
                    }
                } catch (error) {
                    if (!(error instanceof TransportError)) throw error;
                    delay *= 2;
                    continue;
                }
                if (signal.aborted || Date.now() >= expiresAt) break;
                if ((reply.status === 400 || reply.status === 429) && reply.body?.error === "slow_down") {
                    interval += 5000;
                } else if (reply.status === 200) {
                    stage = "verification";
                    const session = await this.id.session(success(reply), endpoints, flow.clientId, deviceId,
                        undefined, signal);
                    if (signal.aborted) return;
                    stage = "storage";
                    flow.commit = this.id.store.update<Phase>(state => {
                        if (signal.aborted || state.pending !== flow.id || state.deviceId !== deviceId) {
                            return "cancelled";
                        }
                        delete state.pending;
                        if (Date.now() >= expiresAt) return "expired";
                        if (state.binding && (state.binding.account !== session.account ||
                            state.binding.clientId !== flow.clientId)) return "wrong_account";
                        state.binding = {clientId: flow.clientId, account: session.account};
                        state.session = session;
                        return "connected";
                    }).then(finish, () => finish("error"));
                    await flow.commit;
                    return;
                } else if (reply.status !== 400 || reply.body?.error !== "authorization_pending") {
                    return finish(failure(reply));
                }
                delay = interval;
            }
            finish("expired");
        } catch {
            finish("error");
        } finally {
            clearTimeout(deadline);
        }
    }
}
