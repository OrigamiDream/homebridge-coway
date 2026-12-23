// Preloaded only by the offline settings child process.
const { provider, metadata, tokens, ok, DEVICE_GRANT } = require('./fixtures');
require('../dist/auth/http').send = async (url, options) => {
    if (url === metadata.device_authorization_endpoint && options.form.client_id === 'synthetic-rejected') {
        return {status: 400, body: {error: 'invalid_request', error_description: 'PRIVATE_PROVIDER_DETAIL'}};
    }
    if (url === metadata.token_endpoint && options.form.grant_type === DEVICE_GRANT) {
        return ok(await tokens("alice", options.form.client_id));
    }
    return provider(url, options);
};
require('node:https').request = () => { throw new Error('Unexpected network request'); };
