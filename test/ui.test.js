const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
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
    assert.equal(messages.length, 0);
    elements.client.value = clientId;
    elements.client.oninput();
    await tick();
    assert.equal(messages[0].path, '/status');
    assert.equal(await store.read(), undefined);
    const next = async () => { if (tick) await tick(); };
    elements.client.value = 'synthetic-rejected';
    elements.client.oninput();
    await elements.start.onclick();
    await until(async () => {await next(); return !elements.start.hidden;});
    assert.match(elements.status.textContent, /obtain a pairing code/);
    assert.doesNotMatch(elements.status.textContent, /PRIVATE_|synthetic-rejected/);
    assert.equal(elements.approval.hidden, true);

    elements.client.value = clientId;
    elements.client.oninput();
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
    assert.equal(elements.region.value, '');
    assert.equal(elements.apply.disabled, true);
    elements.region.value = 'KOR';
    await elements.region.onchange();
    assert.equal(elements.apply.disabled, false);
    await elements.apply.onclick();
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), [
        {platform: 'Coway', authMode: 'device', clientId, _bridge: original._bridge, region: 'KOR'}
    ]);
    const paired = await store.read();
    assert.equal(elements.start.textContent, 'Re-authenticate');
    await elements.start.onclick();
    await until(async () => {await next(); return !elements.out.hidden;});
    const newPair = await store.read();
    assert.equal(paired.deviceId, newPair.deviceId);
    assert.notEqual(paired.session.pairing, newPair.session.pairing);
    await elements.out.onclick();
    assert.deepEqual(await store.read(), {deviceId: paired.deviceId});
    assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_|password|username|device_code|access_token|refresh_token|id_token/);
    assert.doesNotMatch(output.join(''), /PRIVATE_|TEST-CODE|synthetic-ui-client/);
});

test('already paired settings save only the Korea profile and display safe discovery status', async () => {
    const original = {platform: 'Coway', authMode: 'device', clientId, _bridge: {port: 24680}, name: 'Fixture'};
    let saved, updates, discovery;
    const requests = [];
    const homebridge = {
        getPluginConfig: async () => [original],
        updatePluginConfig: async blocks => {updates = blocks;},
        savePluginConfig: async () => {saved = updates;},
        async request(path) {
            requests.push(path);
            return {phase: 'connected', paired: true, bound: true, discovery};
        }
    };
    const html = readFileSync(require.resolve('../homebridge-ui/public/index.html'), 'utf8');
    const elements = Object.fromEntries(Array.from(html.matchAll(/id="(\w+)"/g), ([, id]) =>
        [id, {removeAttribute(key) {delete this[key];}}]));
    await runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
        homebridge, document: {getElementById: id => elements[id]}, clearTimeout, setTimeout
    });
    assert.equal(elements.region.value, '');
    assert.match(elements.status.textContent, /Select your IoCare region/);
    elements.region.value = 'KOR';
    await elements.region.onchange();
    assert.equal(elements.apply.hidden, false);
    assert.equal(elements.apply.textContent, 'Save IoCare region');
    await elements.apply.onclick();
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{...original, region: 'KOR'}]);
    discovery = 'empty';
    await elements.region.onchange();
    assert.match(elements.status.textContent, /zero devices/);
    discovery = 'failed';
    await elements.region.onchange();
    assert.match(elements.status.textContent, /Discovery failed/);
    assert.ok(requests.every(path => path === '/status'));
});
