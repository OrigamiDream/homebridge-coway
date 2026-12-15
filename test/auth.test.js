const test = require('node:test');
const assert = require('node:assert/strict');
const { stat, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { CowayId } = require('../dist/auth/coway-id');
const { SessionStore } = require('../dist/auth/store');
const { DeviceFlow } = require('../dist/auth/device-flow');
const { Reconnect, TransportError, send } = require('../dist/auth/http');
const { IoCareDiscovery } = require('../dist/iocare');
const {clientId, discoveryUrl, metadata, code, tokens, ok, failure, provider, gate, until, fixture,
    ISSUER, IOCARE, DEVICE_GRANT} = require('./fixtures');

test('path-based discovery accepts the exact root issuer and reaches device authorization', async t => {
    const calls = [];
    const {pair} = fixture(t, (url, opts) => {
        calls.push(url);
        return provider(url, opts);
    });
    assert.equal((await pair()).phase, 'connected');
    assert.deepEqual(calls, [discoveryUrl, metadata.device_authorization_endpoint,
        metadata.token_endpoint, metadata.jwks_uri]);
});

test('untrusted discovery stops before authorization and exposes only a safe error stage', async t => {
    for (const issuer of [ISSUER + '/', ISSUER + '/r2/authorization', ISSUER + '/other', 'https://example.org']) {
        const calls = [];
        const {pair, store} = fixture(t, url => {
            calls.push(url);
            return ok({...metadata, issuer, error_description: 'PRIVATE_PROVIDER_DETAIL'});
        });
        assert.deepEqual(await pair(), {phase: 'error', stage: 'discovery', paired: false, bound: false});
        assert.deepEqual(calls, [discoveryUrl]);
        assert.equal((await store.read()).session, undefined);
    }
});

test('a valid signature with a different issuer cannot pair or replace a session on refresh', async t => {
    const bad = await tokens('alice', clientId, undefined, ISSUER + '/r2/authorization');
    let invalid = true;
    const {pair, auth, store} = fixture(t, (url, opts) =>
        invalid && url === metadata.token_endpoint ? ok(bad) : provider(url, opts));
    assert.deepEqual(await pair(), {phase: 'error', stage: 'verification', paired: false, bound: false});
    assert.equal((await store.read()).session, undefined);
    invalid = false;
    assert.equal((await pair()).phase, 'connected');
    await store.update(state => {state.session.expiresAt = 1;});
    const before = await store.read();
    invalid = true;
    await assert.rejects(auth.authorized(clientId), {code: 'ERR_JWT_CLAIM_VALIDATION_FAILED', claim: 'iss'});
    assert.deepEqual(await store.read(), before);
});

test('explicit start, exact fields, single poller, interval, slow_down, backoff, restart and sign-out', async t => {
    const calls = [], delays = [];
    const replies = [failure('authorization_pending'), failure('slow_down'), failure('slow_down'),
        new TransportError(), {status: 503}, failure('authorization_pending'), ok(await tokens())];
    const hold = gate();
    const {flow, store, root, status} = fixture(t, async (url, options) => {
        calls.push({url, options});
        if (url === metadata.device_authorization_endpoint) return ok(code);
        if (url === metadata.token_endpoint) {
            const result = replies.shift();
            if (result instanceof Error) throw result;
            return result;
        }
        return provider(url, options);
    }, async ms => { delays.push(ms); await hold.promise; });
    assert.equal((await status()).phase, 'idle');
    assert.equal(calls.length, 0);
    await flow.start(clientId);
    await until(async () => (await status()).phase === 'pending');
    const results = await Promise.all(Array.from({length: 20}, status));
    assert.deepEqual(delays, [5000]);
    assert.equal(results[0].userCode, code.user_code);
    assert.equal(results[0].verificationUri, code.verification_uri);
    assert.match(results[0].qr, /^data:image\/png;base64,/);
    assert.doesNotMatch(JSON.stringify(results), /PRIVATE_|device_code|id_token/);
    const uuid = (await store.read()).deviceId;
    assert.match(uuid, /^[a-f0-9-]{36}$/);
    assert.deepEqual(calls[1].options.form, {
        client_id: clientId, scope: 'openid offline_access device', device_name: 'Homebridge Coway', device_id: uuid
    });
    hold.resolve();
    await until(async () => (await status()).paired);
    assert.deepEqual(delays, [5000, 5000, 10000, 15000, 30000, 60000, 15000]);
    assert.deepEqual(calls[2].options.form, {client_id: clientId, device_code: code.device_code, grant_type: DEVICE_GRANT});
    const dir = join(root, 'homebridge-coway');
    assert.deepEqual(await readdir(dir), ['session.json']);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, 'session.json'))).mode & 0o777, 0o600);
    const restored = new CowayId(new SessionStore(root), async (url, options) => {
        assert.notEqual(url, metadata.token_endpoint);
        if (url === metadata.revocation_endpoint) {
            calls.push({url, options});
            throw new TransportError();
        }
        return provider(url, options);
    });
    assert.equal((await restored.authorized(clientId)).deviceId, uuid);
    await assert.rejects(restored.authorized('another-client'), Reconnect);
    assert.doesNotMatch(JSON.stringify(await status()), /PRIVATE_|token|account/);
    await restored.signOut(clientId);
    assert.deepEqual(calls.at(-1).options.form, {
        client_id: clientId, token: 'PRIVATE_REFRESH', token_type_hint: 'refresh_token'
    });
    assert.deepEqual(await store.read(), {deviceId: uuid});
});

test('cancellation while token request is in flight fences stale success, including another UI process', async t => {
    const started = gate(), finish = gate();
    const {flow, store, status, auth} = fixture(t, async (url, opts) => {
        if (url === metadata.token_endpoint) {
            started.resolve();
            await finish.promise;
        }
        return provider(url, opts);
    });
    await flow.start(clientId);
    await started.promise;
    const replacement = new DeviceFlow(new CowayId(store, provider), async () => {});
    await replacement.start(clientId);
    await until(async () => (await replacement.status(clientId)).paired);
    const id = (await store.read()).session.pairing;
    finish.resolve();
    await until(async () => (await status()).phase === 'cancelled');
    await flow.cancel(clientId);
    assert.equal((await auth.current(clientId)).pairing, id);
});

test('explicit cancel stops polling and leaves no credentials', async t => {
    let polls = 0;
    const { flow, store, status } = fixture(t, async (url, opts) => {
        if (url === metadata.token_endpoint) polls++;
        return provider(url, opts);
    }, (ms, signal) => new Promise(resolve => signal.addEventListener('abort', resolve, {once: true})));
    await flow.start(clientId);
    await until(async () => (await status()).phase === 'pending');
    assert.equal((await flow.cancel(clientId)).phase, 'cancelled');
    assert.equal((await store.read()).session, undefined);
    assert.equal(polls, 0);
});

for (const [error, phase] of Object.entries({
    access_denied: 'denied', expired_token: 'expired', invalid_client: 'invalid_client',
    invalid_grant: 'invalid_grant', invalid_scope: 'error'
})) {
    test('terminal OAuth response ' + error, async t => {
        const {pair, store} = fixture(t, (url, opts) =>
            url === metadata.token_endpoint ? failure(error) : provider(url, opts));
        assert.equal((await pair()).phase, phase);
        assert.equal((await store.read()).session, undefined);
    });
}

test('local device code expiry stops before the first poll', async t => {
    let polls = 0;
    const {pair} = fixture(t, async (url, opts) => {
        if (url === metadata.device_authorization_endpoint) return ok({...code, expires_in: 1});
        if (url === metadata.token_endpoint) polls++;
        return provider(url, opts);
    }, (ms) => new Promise(resolve => setTimeout(resolve, ms + 5)));
    assert.equal((await pair()).phase, 'expired');
    assert.equal(polls, 0);
});

test('reject mismatched origins, missing grant, forged ID tokens and wrong audience', async t => {
    const {store} = fixture(t);
    for (const changes of [
        {issuer: ISSUER + '/wrong'}, {grant_types_supported: []},
        {token_endpoint: 'http://id.coway.com/token'}, {revocation_endpoint: 'https://id.coway.com.example.org'},
        {jwks_uri: 'https://user@id.coway.com/key'}, {device_authorization_endpoint: 'https://example.org/'}
    ]) {
        const auth = new CowayId(store, async () => ok({...metadata, ...changes}));
        await assert.rejects(auth.discover());
    }
    for (const url of [ISSUER, 'https://example.org/api/v1/com/places', IOCARE + '/other']) {
        await assert.rejects(async () => send(url, {bearer: 'fake'}), /Invalid IoCare/);
    }
    const other = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey;
    for (const bad of [await tokens('alice', 'unrelated'), await tokens('alice', clientId, other)]) {
        const {pair, store} = fixture(t, (url, opts) => url === metadata.token_endpoint ? ok(bad) : provider(url, opts));
        assert.equal((await pair()).phase, 'error');
        assert.equal((await store.read()).session, undefined);
    }
});

test('verified account mismatch cannot silently switch an installation', async t => {
    let account = 'alice';
    const {pair, store} = fixture(t, async (url, opts) =>
        url === metadata.token_endpoint ? ok(await tokens(account)) : provider(url, opts));
    assert.equal((await pair()).phase, 'connected');
    const previous = (await store.read()).session;
    account = 'bob';
    assert.equal((await pair()).phase, 'wrong_account');
    assert.deepEqual((await store.read()).session, previous);
});

test('expiry and concurrent 401s share one refresh, persist rotation, retain omitted token, retry once', async t => {
    const refreshes = [], gets = [];
    const {pair, auth, store, root} = fixture(t, async (url, opts) => {
        if (opts?.form?.grant_type === 'refresh_token') {
            refreshes.push(opts.form.refresh_token);
            return ok({access_token: 'access-' + refreshes.length, token_type: 'Bearer', expires_in: 3600,
                ...(refreshes.length === 1 ? {refresh_token: 'rotated'} : {})});
        }
        if (url.startsWith(IOCARE + '/api/v1/com/places?')) {
            assert.equal(opts.region, 'KOR');
            gets.push(opts.bearer);
            assert.equal((await store.read()).session.refresh, 'rotated');
            return {status: 401};
        }
        return provider(url, opts);
    });
    await pair();
    await store.update(state => { state.session.expiresAt = 1; });
    const other = new CowayId(new SessionStore(root), auth.request);
    await Promise.all([auth, auth, other, other].map(id => id.authorized(clientId)));
    assert.deepEqual(refreshes, ['PRIVATE_REFRESH']);
    const probe = new IoCareDiscovery(auth, clientId, 'KOR');
    const {pairing} = await auth.current(clientId);
    const results = await Promise.allSettled([probe.inspect(pairing), probe.inspect(pairing)]);
    assert.equal(results.every(r => r.status === 'rejected'), true);
    assert.deepEqual(refreshes, ['PRIVATE_REFRESH', 'rotated']);
    assert.deepEqual(gets, ['access-1', 'access-1', 'access-2', 'access-2']);
    assert.equal((await other.current(clientId)).refresh, 'rotated');
});

test('old refresh completing after replacement cannot overwrite or clear it', async t => {
    for (const reply of [ok(await tokens()), failure('invalid_grant')]) {
        const started = gate(), finish = gate();
        const {pair, auth, store} = fixture(t, async (url, opts) => {
            if (opts?.form?.grant_type === 'refresh_token') {
                started.resolve();
                await finish.promise;
                return reply;
            }
            return provider(url, opts);
        });
        await pair();
        await store.update(state => {state.session.expiresAt = 1;});
        const stale = auth.authorized(clientId);
        await started.promise;
        await pair();
        const current = (await store.read()).session;
        finish.resolve();
        await assert.rejects(stale, Reconnect);
        assert.deepEqual((await store.read()).session, current);
    }
});

test('invalid grant and refresh expiry require reconnect on restart without a new login', async t => {
    for (const expired of [true, false]) {
        let refreshes = 0;
        const {pair, auth, store} = fixture(t, (url, opts) => {
            if (opts?.form?.grant_type === 'refresh_token') {
                refreshes++;
                return failure('invalid_grant');
            }
            return provider(url, opts);
        });
        await pair();
        await store.update(state => {
            if (expired) state.session.refreshExpiresAt = 1;
            else state.session.expiresAt = 1;
        });
        await assert.rejects(auth.authorized(clientId), Reconnect);
        assert.equal((await store.read()).session, undefined);
        assert.equal((await new DeviceFlow(auth).status(clientId)).phase, 'reconnect');
        assert.equal(refreshes, expired ? 0 : 1);
    }
});

test('native HTTPS uses form encoding, validates TLS and never follows a redirect or replays a failed POST', async t => {
    const { EventEmitter } = require('node:events');
    const https = require('node:https');
    const calls = [];
    t.mock.method(https, 'request', (url, options, respond) => {
        const req = new EventEmitter();
        req.end = body => {
            calls.push({url: url.href, options, body});
            if (calls.length === 1) {
                const res = new EventEmitter();
                res.statusCode = 307;
                res.headers = {location: 'https://example.org/'};
                respond(res);
                res.emit('end');
            } else {
                req.emit('error', new Error('sensitive details'));
            }
            req.emit('close');
        };
        return req;
    });
    const form = {client_id: clientId, scope: 'openid offline_access device', device_name: 'Homebridge Coway'};
    assert.equal((await send(metadata.device_authorization_endpoint, {form})).status, 307);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(calls[0].body, 'client_id=synthetic-ui-client&scope=openid+offline_access+device&device_name=Homebridge+Coway');
    assert.equal(calls[0].options.rejectUnauthorized, true);
    assert.equal(calls[0].options.minVersion, 'TLSv1.2');
    await assert.rejects(send(metadata.token_endpoint, {form}), TransportError);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.headers.region, undefined);
    assert.equal(calls[1].options.headers['Accept-Language'], undefined);
    for (const [url, options] of [
        [metadata.token_endpoint, {region: 'KOR', form}],
        [IOCARE + '/api/v1/com/places', {bearer: 'synthetic', region: 'arbitrary'}],
        [IOCARE + '/api/v1/com/places', {bearer: 'synthetic', region: 'KOR', form}],
        [IOCARE + '/api/v1/com/places/1/devices/2/control-status', {bearer: 'synthetic', region: 'KOR'}],
        [IOCARE + '/api/v1/com/places/9007199254740993/devices', {bearer: 'synthetic', region: 'KOR'}],
        ['https://example.org/api/v1/com/places', {bearer: 'synthetic', region: 'KOR'}]
    ]) await assert.rejects(async () => send(url, options), /Invalid IoCare/);
    assert.equal(calls.length, 2);
    await assert.rejects(send(IOCARE + '/api/v1/com/places', {bearer: 'synthetic', region: 'KOR'}), TransportError);
    assert.equal(calls[2].options.headers.region, 'KOR');
    assert.equal(calls[2].options.headers['Accept-Language'], 'ko-KR');
    assert.equal(calls[2].options.method, 'GET');
    assert.equal(calls[2].options.headers.Authorization, 'Bearer synthetic');
});

test('concurrent callers share a failed refresh and keep the prior session for recovery', async t => {
    let attempts = 0;
    const {pair, auth, store} = fixture(t, async (url, opts) => {
        if (opts?.form?.grant_type === 'refresh_token') {
            attempts++;
            await new Promise(resolve => setTimeout(resolve, 50));
            throw new TransportError();
        }
        return provider(url, opts);
    });
    await pair();
    await store.update(state => {state.session.expiresAt = 1;});
    const before = await store.read();
    const results = await Promise.allSettled(Array.from({length: 12}, () => auth.authorized(clientId)));
    assert.equal(attempts, 1);
    assert.ok(results.every(result => result.reason instanceof TransportError));
    assert.deepEqual(await store.read(), before);
});

test('rotated tokens are never handed to IoCare if persistence fails', async t => {
    const {pair, auth, store} = fixture(t, async (url, opts) => {
        if (opts?.form?.grant_type === 'refresh_token') {
            return ok({token_type: 'Bearer', access_token: 'replacement', refresh_token: 'replacement', expires_in: 1000});
        }
        return provider(url, opts);
    });
    await pair();
    await store.update(state => {state.session.expiresAt = 1;});
    const before = await store.read();
    t.mock.method(store, 'update', async () => {throw new Error('disk unavailable');});
    await assert.rejects(auth.authorized(clientId), /disk unavailable/);
    assert.deepEqual(await store.read(), before);
});

test('a replaced flow cannot complete after late approval, even if its transport ignores abort', async t => {
    const delayed = gate(), started = gate(), late = gate();
    let count = 0;
    const {pair, store, flow} = fixture(t, async (url, opts) => {
        if (url === metadata.token_endpoint && ++count === 1) {
            started.resolve();
            await delayed.promise;
            late.resolve();
            return ok(await tokens('previous-account'));
        }
        return provider(url, opts);
    });
    await flow.start(clientId);
    await started.promise;
    await flow.cancel(clientId);
    assert.equal((await pair()).phase, 'connected');
    const replacement = await store.read();
    delayed.resolve();
    await late.promise;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(await store.read(), replacement);
});

test('status waits for the account decision between atomic rename and lock release', async t => {
    let account = 'alice';
    const {pair, store, flow, status} = fixture(t, async (url, opts) =>
        url === metadata.token_endpoint ? ok(await tokens(account)) : provider(url, opts));
    await pair();
    account = 'bob';
    const renamed = gate(), release = gate();
    const update = store.update.bind(store);
    t.mock.method(store, 'update', async fn => {
        const result = await update(fn);
        if (result === 'wrong_account') {
            renamed.resolve();
            await release.promise;
        }
        return result;
    });
    await flow.start(clientId);
    await renamed.promise;
    const observing = status();
    await new Promise(resolve => setTimeout(resolve, 10));
    release.resolve();
    assert.equal((await observing).phase, 'wrong_account');
});
