const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { CowayId } = require('../dist/auth/coway-id');
const { DeviceFlow } = require('../dist/auth/device-flow');
const { COWAY_PUBLIC_CLIENT_ID } = require('../dist/auth/public-client');
const { SessionStore, validClient } = require('../dist/auth/store');

class CowaySettings extends HomebridgePluginUiServer {
    constructor() {
        super();
        const auth = this.homebridgeStoragePath && new CowayId(new SessionStore(this.homebridgeStoragePath));
        const flow = auth && new DeviceFlow(auth);
        // Serialize UI actions. The actual poller runs independently of status requests.
        let queue = Promise.resolve();
        for (const action of ['start', 'status', 'cancel', 'signOut']) {
            this.onRequest('/' + action, (body) => {
                const clientId = body?.clientId === undefined ? COWAY_PUBLIC_CLIENT_ID : body.clientId;
                if (!flow) return { phase: 'error', stage: 'storage' };
                if (!validClient(clientId)) return { phase: 'invalid_client' };
                queue = queue.then(() => flow[action](clientId)).catch(() => ({ phase: 'error' }));
                return queue;
            });
        }
        this.onRequest('/signOutPrevious', () => {
            if (!flow) return { phase: 'error', stage: 'storage' };
            queue = queue.then(async () => {
                const state = await auth.store.read();
                const previous = state?.binding?.clientId;
                if (validClient(previous) && previous !== COWAY_PUBLIC_CLIENT_ID) {
                    await auth.signOut(previous, state);
                }
                return flow.status(COWAY_PUBLIC_CLIENT_ID);
            }).catch(() => ({ phase: 'error' }));
            return queue;
        });
        this.ready();
    }
}

new CowaySettings();
