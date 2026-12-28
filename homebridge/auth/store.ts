import {randomUUID} from "node:crypto";
import {chmod, lstat, mkdir, open, readFile, rename, unlink} from "node:fs/promises";
import {join} from "node:path";
import {lock} from "proper-lockfile";

const discoveryStatuses = ["no_places", "empty", "unmapped", "supported", "air", "mixed", "incomplete", "failed"] as const;
export type DiscoveryStatus = typeof discoveryStatuses[number];

export interface Session {
    discovery?: DiscoveryStatus;
    clientId: string;
    deviceId: string;
    account: string;
    pairing: string;
    revision: string;
    access: string;
    refresh: string;
    expiresAt: number;
    refreshExpiresAt?: number;
}

interface State {
    deviceId: string;
    pending?: string;
    binding?: {clientId: string; account: string};
    session?: Session;
}

export function validClient(value: unknown): value is string {
    return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value);
}

// Homebridge and its settings server run in separate processes. Keep a single
// active account for the singular platform and serialize changes on disk.
export class SessionStore {
    private readonly directory: string;
    private readonly file: string;

    constructor(storagePath: string) {
        if (!storagePath) throw new Error("Missing Homebridge storage");
        this.directory = join(storagePath, "homebridge-coway");
        this.file = join(this.directory, "session.json");
    }

    private async exclusive<T>(name: string, action: (valid: () => boolean) => Promise<T>): Promise<T> {
        await mkdir(this.directory, {recursive: true, mode: 0o700});
        const dir = await lstat(this.directory);
        if (!dir.isDirectory()) throw new Error("Invalid storage directory");
        if (dir.mode & 0o077) await chmod(this.directory, 0o700);
        let valid = true;
        const release = await lock(join(this.directory, name), {
            realpath: false, stale: 30000, retries: {retries: 120, minTimeout: 20, maxTimeout: 500},
            onCompromised: () => { valid = false; }
        });
        try {
            return await action(() => valid);
        } finally {
            if (valid) await release();
        }
    }

    // Keep the state lock short. A slow token exchange must not block a new pairing.
    withRefreshLock<T>(action: (valid: () => boolean) => Promise<T>): Promise<T> {
        return this.exclusive("refresh", action);
    }

    async read(): Promise<State | undefined> {
        try {
            const stat = await lstat(this.file);
            if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077))) {
                throw new Error("Unsafe Coway token file");
            }
            const state: State = JSON.parse(await readFile(this.file, "utf8"));
            const session = state.session;
            if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(state.deviceId) ||
                (session && (session.deviceId !== state.deviceId || !session.account ||
                    session.account !== state.binding?.account || session.clientId !== state.binding.clientId ||
                    !session.access || !session.refresh || !session.pairing || !session.revision ||
                    (session.discovery !== undefined && !discoveryStatuses.includes(session.discovery)) ||
                    !Number.isFinite(session.expiresAt) || (session.refreshExpiresAt !== undefined &&
                        !Number.isFinite(session.refreshExpiresAt))))) {
                throw new Error("Invalid Coway session");
            }
            return state;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
    }

    update<T>(change: (state: State) => T): Promise<T> {
        return this.exclusive("state", async valid => {
            const state = await this.read() || {deviceId: randomUUID()};
            const result = change(state);
            const temp = this.file + "." + randomUUID();
            const handle = await open(temp, "wx", 0o600);
            try {
                try {
                    await handle.writeFile(JSON.stringify(state));
                    await handle.sync();
                } finally {
                    await handle.close();
                }
                if (!valid()) throw new Error("Lost state lock");
                await rename(temp, this.file);
            } finally {
                await unlink(temp).catch(() => {});
            }
            return result;
        });
    }
}
