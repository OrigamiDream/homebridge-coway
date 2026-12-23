import {createHash, randomUUID} from "node:crypto";
import {createLocalJWKSet, jwtVerify} from "jose";
import {DEVICE_GRANT, DISCOVERY_URL, PROVIDER_ORIGIN, providerUrl, Reconnect, send, Send, success} from "./http";
import {Session, SessionStore} from "./store";

// Coway publishes metadata under /r2/authorization but identifies the
// provider and its ID tokens by the exact root URL, without a trailing slash.
const EXPECTED_ISSUER = PROVIDER_ORIGIN;

interface DiscoveredProvider {
    issuer: typeof EXPECTED_ISSUER;
    authorize: string;
    token: string;
    revoke: string;
    keys: string;
}

export function seconds(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 ||
        !Number.isSafeInteger(value * 1000)) throw new Error("Invalid duration");
    return value * 1000;
}

export function required(value: unknown): string {
    if (typeof value !== "string" || !value || /\s/.test(value)) throw new Error("Invalid token response");
    return value;
}

export class CowayId {
    private refreshing?: {revision: string; promise: Promise<Session>};

    constructor(readonly store: SessionStore, readonly request: Send = send) {}

    async discover(signal?: AbortSignal): Promise<DiscoveredProvider> {
        const metadata = success(await this.request(DISCOVERY_URL, {signal}));
        const issuer: unknown = metadata.issuer;
        if (issuer !== EXPECTED_ISSUER || !Array.isArray(metadata.grant_types_supported) ||
            !metadata.grant_types_supported.includes(DEVICE_GRANT)) throw new Error("Unsupported provider");
        return {
            issuer,
            authorize: providerUrl(metadata.device_authorization_endpoint),
            token: providerUrl(metadata.token_endpoint),
            revoke: providerUrl(metadata.revocation_endpoint),
            keys: providerUrl(metadata.jwks_uri)
        };
    }

    async session(data: any, provider: DiscoveredProvider, clientId: string, deviceId: string,
                  previous?: Session, signal?: AbortSignal): Promise<Session> {
        const now = Date.now();
        if (data.token_type?.toLowerCase() !== "bearer") throw new Error("Expected bearer token");
        const access = required(data.access_token);
        const refresh = required(data.refresh_token === undefined ? previous?.refresh : data.refresh_token);
        let account = previous?.account;
        if (!previous || data.id_token !== undefined) {
            const jwks = success(await this.request(provider.keys, {signal}));
            const {payload} = await jwtVerify(required(data.id_token), createLocalJWKSet(jwks), {
                algorithms: ["RS256", "PS256", "ES256"],
                issuer: provider.issuer, audience: clientId, requiredClaims: ["exp", "iat", "sub"]
            });
            if ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
                payload.azp !== clientId) throw new Error("Unexpected authorized party");
            const subject = createHash("sha256").update(required(payload.sub)).digest("hex");
            if (account && subject !== account) throw new Error("Account changed on refresh");
            account = subject;
        }
        if (!account) throw new Error("Missing account");
        return {
            access, refresh, account, clientId, deviceId, pairing: previous?.pairing ?? randomUUID(),
            revision: randomUUID(), expiresAt: now + seconds(data.expires_in),
            refreshExpiresAt: data.refresh_expires_in === undefined
                ? previous?.refreshExpiresAt : now + seconds(data.refresh_expires_in)
        };
    }

    // Explicit UI action only. Drop local credentials even when revocation is offline.
    async signOut(clientId: string, expected?: Awaited<ReturnType<SessionStore["read"]>>): Promise<void> {
        const current = expected ?? await this.store.read();
        const session = await this.store.withRefreshLock(() => this.store.update(state => {
            if (state.binding?.clientId !== clientId || state.binding?.account !== current?.binding?.account ||
                state.session?.pairing !== current?.session?.pairing ||
                state.pending !== current?.pending) throw new Reconnect();
            const old = state.session;
            delete state.session;
            delete state.binding;
            delete state.pending;
            return old;
        }));
        if (!session) return;
        try {
            const endpoints = await this.discover();
            await this.request(endpoints.revoke, {form: {
                client_id: clientId, token: session.refresh, token_type_hint: "refresh_token"
            }});
        } catch {
            // Remote cleanup is best effort. Never expose tokens or HTTP errors to the UI.
        }
    }

    async current(clientId: string, pairing?: string): Promise<Session> {
        const session = (await this.store.read())?.session;
        if (!session || session.clientId !== clientId || (pairing && pairing !== session.pairing)) {
            throw new Reconnect();
        }
        return session;
    }

    // The refresh lock also covers separate bridge processes. Re-read after acquiring
    // it so a burst of expired requests / 401s consumes only one refresh grant.
    async authorized(clientId: string, pairing?: string, rejectedRevision?: string): Promise<Session> {
        const snapshot = await this.current(clientId, pairing);
        const usable = (session: Session) => session.expiresAt > Date.now() + 15000 &&
            session.revision !== rejectedRevision && !refreshExpired(session);
        if (usable(snapshot)) return snapshot;
        if (this.refreshing?.revision === snapshot.revision) return this.refreshing.promise;
        const promise = this.store.withRefreshLock(async valid => {
            const old = await this.current(clientId, snapshot.pairing);
            if (old.revision !== snapshot.revision) return old;

            const commit = async (next?: Session) => {
                await this.store.update(state => {
                    if (!valid() || state.session?.revision !== old.revision) throw new Reconnect();
                    // A concurrent discovery check may have finished during the exchange.
                    if (next) next.discovery = state.session.discovery;
                    state.session = next;
                });
                if (!next) throw new Reconnect();
                return next;
            };
            if (refreshExpired(old)) return commit();
            const endpoints = await this.discover();
            const reply = await this.request(endpoints.token, {form: {
                grant_type: "refresh_token", client_id: clientId, refresh_token: old.refresh
            }});
            if ((reply.status === 400 || reply.status === 401) && reply.body?.error === "invalid_grant") {
                return commit();
            }
            const next = await this.session(success(reply), endpoints, clientId, old.deviceId, old);
            return commit(next);
        });
        this.refreshing = {revision: snapshot.revision, promise};
        try {
            return await promise;
        } finally {
            if (this.refreshing?.promise === promise) this.refreshing = undefined;
        }
    }
}

export function refreshExpired(session: Session) {
    return session.refreshExpiresAt !== undefined && session.refreshExpiresAt <= Date.now();
}
