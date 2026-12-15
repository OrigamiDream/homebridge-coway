const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { CowayId } = require('../dist/auth/coway-id');
const { DeviceFlow } = require('../dist/auth/device-flow');
const { SessionStore, validClient } = require('../dist/auth/store');

class CowaySettings extends HomebridgePluginUiServer {
    constructor() {
        super();
        const flow = this.homebridgeStoragePath &&
            new DeviceFlow(new CowayId(new SessionStore(this.homebridgeStoragePath)));
        // Serialize UI actions. The actual poller runs independently of status requests.
        let queue = Promise.resolve();
        for (const action of ['start', 'status', 'cancel', 'signOut']) {
            this.onRequest('/' + action, ({ clientId }) => {
                if (!flow) return { phase: 'error', stage: 'storage' };
                if (!validClient(clientId)) return { phase: 'invalid_client' };
                queue = queue.then(() => flow[action](clientId)).catch(() => ({ phase: 'error' }));
                return queue;
            });
        }
        this.ready();
    }
}

new CowaySettings();
