// Preloaded only by the offline settings child process.
const { provider } = require('./fixtures');
require('../dist/auth/http').send = provider;
require('node:https').request = () => { throw new Error('Unexpected network request'); };
