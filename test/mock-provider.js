// Preloaded only by the offline settings child process.
const { provider, metadata } = require('./fixtures');
require('../dist/auth/http').send = async (url, options) => {
    if (url === metadata.device_authorization_endpoint && options.form.client_id === 'synthetic-rejected') {
        return {status: 400, body: {error: 'invalid_request', error_description: 'PRIVATE_PROVIDER_DETAIL'}};
    }
    return provider(url, options);
};
require('node:https').request = () => { throw new Error('Unexpected network request'); };
