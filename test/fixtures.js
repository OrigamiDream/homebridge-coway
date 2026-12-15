const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { generateKeyPairSync } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { SignJWT } = require('jose');
const { IOCARE, DEVICE_GRANT } = require('../dist/auth/http');
const { SessionStore } = require('../dist/auth/store');
const { CowayId } = require('../dist/auth/coway-id');
const { DeviceFlow } = require('../dist/auth/device-flow');

const clientId = 'synthetic-ui-client';
// Keep these independent of the code under test. The issuer is the root
// even though the discovery document and endpoints live under a path.
const ISSUER = 'https://id.coway.com';
const discoveryUrl = 'https://id.coway.com/r2/authorization/.well-known/openid-configuration';
const oidc = 'https://id.coway.com/r2/authorization/oidc/';
const metadata = {
    issuer: ISSUER,
    grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    device_authorization_endpoint: oidc + 'device_authorization',
    token_endpoint: oidc + 'token',
    revocation_endpoint: oidc + 'token/revoke',
    jwks_uri: oidc + 'certs'
};
const code = {
    device_code: 'PRIVATE_DEVICE', user_code: 'TEST-CODE', expires_in: 600,
    verification_uri: ISSUER + '/verify', verification_uri_complete: ISSUER + '/verify?code=TEST-CODE'
};
const { privateKey, publicKey } = generateKeyPairSync('ec', {namedCurve: 'P-256'});
const keys = {keys: [publicKey.export({format: 'jwk'})]};
const ok = body => ({status: 200, body});
const failure = error => ({status: 400, body: {error}});
async function tokens(sub = 'alice', audience = clientId, key = privateKey, issuer = ISSUER) {
    const jwt = await new SignJWT({}).setProtectedHeader({alg: 'ES256'}).setSubject(sub)
        .setIssuedAt().setIssuer(issuer).setAudience(audience).setExpirationTime('1h').sign(key);
    return {token_type: 'Bearer', access_token: 'PRIVATE_ACCESS', refresh_token: 'PRIVATE_REFRESH',
        id_token: jwt, expires_in: 3600, refresh_expires_in: 86400};
}
async function provider(url, options = {}) {
    if (url === discoveryUrl) return ok(metadata);
    if (url === metadata.device_authorization_endpoint) return ok({...code, interval: 1});
    if (url === metadata.jwks_uri) return ok(keys);
    if (url === metadata.token_endpoint && options.form.grant_type === DEVICE_GRANT) return ok(await tokens());
    if (url === metadata.revocation_endpoint) return ok();
    throw new Error('Unexpected offline request');
}
function gate() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return {promise, resolve};
}
async function until(fn, limit = 3000) {
    const end = Date.now() + limit;
    do {
        const value = await fn();
        if (value) return value;
        await sleep(10);
    } while (Date.now() < end);
    throw new Error('Timed out waiting for fixture');
}
function fixture(t, send = provider, pause = async () => {}) {
    const root = mkdtempSync(join(tmpdir(), 'coway-fixture-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const store = new SessionStore(root);
    const auth = new CowayId(store, send);
    const flow = new DeviceFlow(auth, pause);
    const status = () => flow.status(clientId);
    const pair = async () => {
        await flow.start(clientId);
        return until(async () => {
            const result = await status();
            if (!['pending', 'starting'].includes(result.phase)) return result;
        });
    };
    return {root, store, auth, flow, pair, status};
}
module.exports = {clientId, discoveryUrl, metadata, code, tokens, ok, failure, provider, gate, until, fixture, ISSUER, IOCARE, DEVICE_GRANT};
