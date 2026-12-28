const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { COWAY_PUBLIC_CLIENT_ID } = require('../dist/auth/public-client');
const { clientId, fixture, until } = require('./fixtures');

test('settings HTML and plugin-ui-utils child IPC: start, cancel, retry, save, re-authenticate and sign out',
    {timeout: 15000}, async t => {
    const {root, store} = fixture(t);
    assert.equal(require('../config.schema.json').customUi, true);
    const child = fork(require.resolve('../homebridge-ui/server.js'), [], {
        env: {...process.env, HOMEBRIDGE_STORAGE_PATH: root},
        execArgv: ['--require', require.resolve('./mock-provider')], silent: true
    });
    const output = [];
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data.toString()));
    t.after(() => child.kill());
    assert.equal((await once(child, 'message'))[0].action, 'ready');
    const messages = [];
    const original = {platform: 'Coway', username: 'fixture', password: 'fixture', _bridge: {port: 24680}};
    let saved, updates;
    const homebridge = {
        getPluginConfig: async () => [original],
        updatePluginConfig: async blocks => {updates = blocks;},
        savePluginConfig: async () => {saved = updates;},
        async request(path, body) {
            const requestId = messages.length;
            const response = once(child, 'message');
            child.send({action: 'request', path, body, requestId});
            const [{payload}] = await response;
            assert.equal(payload.success, true);
            assert.equal(payload.requestId, requestId);
            messages.push({path, body, result: payload.data});
            return payload.data;
        }
    };

    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    let tick;
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]},
        setTimeout: fn => {tick = fn;}, clearTimeout: () => {tick = undefined;}
    });
    assert.equal(messages[0].path, '/status');
    assert.equal(Object.keys(messages[0].body).length, 0);
    assert.equal(await store.read(), undefined);
    assert.equal(elements.client, undefined);
    assert.equal(elements.region, undefined);
    assert.equal(elements.start.textContent, 'Sign In');
    assert.doesNotMatch(html, /\b(?:test client|release client|Korea|Disconnect Test Pairing)\b/i);
    const next = async () => { if (tick) await tick(); };
    await elements.start.onclick();
    await until(async () => {await next(); return !elements.approval.hidden;});
    assert.equal(elements.code.textContent, 'TEST-CODE');
    assert.equal(elements.qr.hidden, false);
    assert.match(elements.uri.href, /^https:\/\/id\.coway\.com\//);
    await elements.cancel.onclick();
    assert.equal(elements.approval.hidden, true);
    assert.equal(elements.code.textContent, '');
    assert.equal(elements.qr.src, undefined);
    assert.equal((await store.read()).session, undefined);

    await elements.start.onclick();
    await until(async () => {await next(); return !elements.apply.hidden;});
    assert.equal(saved, undefined);
    await elements.apply.onclick();
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), [
        {platform: 'Coway', authMode: 'device', _bridge: original._bridge, region: 'KOR'}
    ]);
    const paired = await store.read();
    assert.equal(paired.session.clientId, COWAY_PUBLIC_CLIENT_ID);
    assert.equal(elements.start.textContent, 'Sign In Again');
    await elements.start.onclick();
    await until(async () => {await next(); return !elements.out.hidden;});
    const newPair = await store.read();
    assert.equal(paired.deviceId, newPair.deviceId);
    assert.notEqual(paired.session.pairing, newPair.session.pairing);
    await elements.out.onclick();
    assert.deepEqual(await store.read(), {deviceId: paired.deviceId});
    // A preview may have paired a test client without ever saving it in config.
    const old = {...paired.session, account: 'test-account', clientId, refreshExpiresAt: 1};
    await store.update(state => {
        state.binding = {clientId, account: old.account};
        state.session = old;
    });
    const before = await store.read();
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]},
        setTimeout: fn => {tick = fn;}, clearTimeout: () => {tick = undefined;}
    });
    assert.equal(elements.start.disabled, true);
    assert.equal(elements.out.textContent, 'Disconnect');
    assert.deepEqual(await store.read(), before);
    await elements.out.onclick();
    assert.deepEqual(await store.read(), {deviceId: paired.deviceId});
    assert.equal(elements.start.disabled, false);
    assert.equal(elements.start.textContent, 'Sign In');
    assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_|password|username|device_code|access_token|refresh_token|id_token/);
    assert.doesNotMatch(output.join(''), /PRIVATE_|TEST-CODE|synthetic-ui-client/);
});

test('existing test pairing preserves its client and saves the Korea profile', async () => {
    const original = {platform: 'Coway', authMode: 'device', clientId, _bridge: {port: 24680}, name: 'Fixture'};
    let saved, updates, discovery;
    const requests = [];
    const homebridge = {
        getPluginConfig: async () => [original],
        updatePluginConfig: async blocks => {updates = blocks;},
        savePluginConfig: async () => {saved = updates;},
        async request(path, body) {
            requests.push([path, body.clientId]);
            return {phase: 'connected', paired: true, bound: true, discovery};
        }
    };
    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]}, clearTimeout, setTimeout
    });
    assert.match(elements.status.textContent, /Save to check for devices/);
    assert.equal(elements.apply.hidden, false);
    await elements.apply.onclick();
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{...original, region: 'KOR'}]);
    assert.ok(requests.every(([path, id]) => path === '/status' && id === clientId));
});

test('an unbound saved test ID falls back to the bundled release client', async () => {
    const requests = [];
    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    const homebridge = {
        getPluginConfig: async () => [{platform: 'Coway', authMode: 'device', clientId, region: 'KOR'}],
        async request(path, body) {
            requests.push([path, body.clientId]);
            return {phase: 'idle'};
        }
    };
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]}, clearTimeout, setTimeout
    });
    await elements.start.onclick();
    assert.deepEqual(requests, [['/status', clientId], ['/status', undefined], ['/start', undefined]]);
});

test('polling preserves the text node backing the visible approval code', async () => {
    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    let timer;
    let approval;
    let codeNode = {value: ''};
    Object.defineProperty(elements.code, 'textContent', {
        get: () => codeNode.value,
        set: value => {codeNode = {value};}
    });
    const homebridge = {
        getPluginConfig: async () => [],
        async request(path) {
            if (path === '/start') approval = {phase: 'pending', userCode: 'ABCD-1234'};
            if (path === '/cancel') approval = undefined;
            return approval ?? {phase: 'idle'};
        }
    };
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]},
        setTimeout: fn => {timer = fn;}, clearTimeout: () => {timer = undefined;}
    });
    await elements.start.onclick();
    assert.equal(codeNode.value, 'ABCD-1234');
    const selected = codeNode;
    await timer();
    await timer();
    assert.equal(codeNode, selected, 'unchanged polling must keep the selected text node');
    approval = {phase: 'pending', userCode: 'EFGH-5678'};
    await timer();
    assert.equal(codeNode.value, 'EFGH-5678');
    assert.notEqual(codeNode, selected);
    await elements.cancel.onclick();
    assert.equal(codeNode.value, '');
});

test('a saved preview override can switch to the paired public client and describe both lock controls', async () => {
    let saved = {platform: 'Coway', authMode: 'device', region: 'KOR', clientId};
    let discovery = 'supported';
    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const homebridge = {
        getPluginConfig: async () => [saved],
        updatePluginConfig: async ([next]) => {saved = next;},
        savePluginConfig: async () => {},
        async request(path, body) {
            assert.equal(path, '/status');
            return body.clientId ? {phase: 'other_client'} :
                {phase: 'connected', paired: true, bound: true, discovery};
        }
    };
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    const open = () => runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]}, clearTimeout, setTimeout
    });
    await open();
    assert.equal(elements.apply.hidden, false);
    await elements.apply.onclick();
    assert.equal(saved.clientId, undefined);
    await open();
    assert.match(elements.status.textContent, /Water purifier found.*Hot Water.*Cold Water.*cooling off/);
    discovery = 'air';
    await open();
    assert.match(elements.status.textContent, /Air purifier found/);
    assert.doesNotMatch(elements.status.textContent, /Water purifier|Cold Water/);
    discovery = 'mixed';
    await open();
    assert.match(elements.status.textContent, /Air and water purifiers found.*Cold Water.*cooling off/);
    assert.equal(elements.apply.hidden, true);
});
