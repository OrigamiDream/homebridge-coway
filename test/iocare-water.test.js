const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const {gate, IOCARE} = require('./fixtures');
const {DeviceType} = require('../dist/enumerations');
const {send} = require('../dist/auth/http');
const {scenario, serial, device, home, places, listing, connection, status, control, success, page,
    unavailable} = require('./iocare-fixtures');

test('IoCare+ registers CHP-7210N, publishes real lock values and never writes during polling', async t => {
    const {start, registered, requests, writes, api, status: pairing, lock, cloud, driver, logs} = await scenario(t);
    await start();
    assert.equal(registered.length, 1);
    const [item] = registered;
    const {Service, Characteristic} = api.hap;
    assert.equal(item.UUID, api.hap.uuid.generate(serial));
    assert.equal(item.getService(Service.AccessoryInformation).getCharacteristic(Characteristic.Model).value, 'CHP-7210N');
    assert.equal(item.getService(Service.Valve), undefined);
    assert.equal((await pairing()).discovery, 'supported');
    assert.deepEqual(requests.map(r => r.url.pathname), [places, listing, connection, status]);
    assert.equal(await lock('hot').current.handleGetRequest(), 1);
    assert.equal(await lock('hot').target.handleGetRequest(), 1);
    assert.equal(await lock('cold').current.handleGetRequest(), 0);
    assert.equal(await lock('cold').target.handleGetRequest(), 0);
    cloud.attributes = {'0002': '0', '0003': '1'};
    await driver().refresh();
    assert.equal(lock('cold').current.value, 1);
    assert.equal(lock('hot').target.value, 0);
    assert.ok(requests.every(({url, options, data}) => url.origin === IOCARE && options.method === 'GET' &&
        !data && options.headers.Authorization === 'Bearer PRIVATE_ACCESS' && options.headers.region === 'KOR' &&
        options.headers['Accept-Language'] === 'ko-KR'));
    assert.deepEqual(writes, []);
    assert.doesNotMatch(logs.join(' ') + JSON.stringify(item.context), /PRIVATE_|SYNTHETIC|Kitchen|access_token/);
});

test('each HomeKit lock sends only its own attribute and confirms both directions, including a no-op', async t => {
    const {start, requests, writes, lock} = await scenario(t);
    await start();
    for (const [channel, value] of [['hot', 1], ['cold', 1], ['hot', 0], ['cold', 0], ['hot', 1]]) {
        await lock(channel).target.handleSetRequest(value);
        assert.equal(await lock(channel).current.handleGetRequest(), value);
        assert.equal(await lock(channel).target.handleGetRequest(), value);
    }
    assert.deepEqual(writes, [{'0002': '0'}, {'0003': '1'}, {'0002': '1'}, {'0003': '2'}]
        .map(attributes => ({path: control, command: {attributes, isMultiControl: false, refreshFlag: false}})));
    for (const {options, url} of requests.filter(r => r.options.method === 'POST')) {
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.equal(options.headers.Authorization, 'Bearer PRIVATE_ACCESS');
        assert.equal(options.headers.region, 'KOR');
        assert.equal(url.href, IOCARE + control);
        assert.equal(options.rejectUnauthorized, true);
    }
});

test('delayed readback and concurrent updates serialize without overwriting a lock or replaying a POST', async t => {
    const {start, cloud, writes, lock, driver} = await scenario(t);
    await start();
    const entered = gate(), resume = gate();
    let readback = 0;
    cloud.command = async body => {
        if (body.attributes['0003']) {
            entered.resolve();
            await resume.promise;
        } else cloud.attributes['0002'] = 0;
        return undefined;
    };
    cloud.status = () => {
        if (writes.length && ++readback === 2) cloud.attributes['0003'] = 1;
        return success({statusInfo: {attributes: cloud.attributes}});
    };
    const hot = lock('hot').target.handleSetRequest(0);
    await entered.promise;
    const poll = driver().refresh();
    const cold = lock('cold').target.handleSetRequest(1);
    assert.equal(lock('hot').current.value, 1);
    assert.equal(writes.length, 1);
    resume.resolve();
    await Promise.all([hot, poll, cold]);
    assert.equal(writes.length, 2);
    assert.equal(lock('hot').current.value, 0);
    assert.equal(lock('cold').current.value, 1);
});

for (const [reason, command, postStatus] of [
    ['business error', () => ({code: 'F1016'})],
    ['nested rejection', () => ({code: 'S1000', header: {error_code: 'offline'}})],
    ['401', () => success({}), 401],
    ['transport failure', () => { throw Error('PRIVATE_ERROR'); }],
    ['unconfirmed success', () => success({})]
]) {
    test(reason + ' never reports a successful unlock or retries the write', async t => {
        const {start, cloud, lock, writes, driver, logs} = await scenario(t);
        await start();
        cloud.command = command;
        cloud.postStatus = postStatus;
        await assert.rejects(lock('hot').target.handleSetRequest(0), unavailable);
        assert.equal(writes.length, 1);
        await assert.rejects(lock('hot').current.handleGetRequest(), unavailable);
        await driver().refresh();
        assert.equal(await lock('hot').target.handleGetRequest(), 1);
        assert.doesNotMatch(logs.join(' '), /PRIVATE_|SYNTHETIC/);
    });
}

test('offline and malformed status cannot be used to unlock, and a valid poll restores service', async t => {
    const {start, cloud, lock, driver, writes} = await scenario(t);
    cloud.connected = false;
    await start();
    await assert.rejects(lock('hot').target.handleSetRequest(0), unavailable);
    await assert.rejects(lock('cold').current.handleGetRequest(), unavailable);
    cloud.connected = true;
    for (const invalid of [null, false, '02', undefined, 0, 3, {}]) {
        cloud.attributes['0003'] = invalid;
        await driver().refresh();
        await assert.rejects(lock('hot').current.handleGetRequest(), unavailable);
        await assert.rejects(lock('hot').target.handleSetRequest(0), unavailable);
    }
    cloud.attributes['0003'] = 2;
    await driver().refresh();
    assert.equal(await lock('hot').current.handleGetRequest(), 1);
    assert.deepEqual(writes, []);
});

test('stale pairing, sign-out and shutdown fence reads and commands even before the next poll', async t => {
    const {start, cloud, lock, writes, store, requests, api} = await scenario(t);
    await start();
    const entered = gate(), resume = gate();
    cloud.status = async () => {
        entered.resolve();
        await resume.promise;
        return success({statusInfo: {attributes: cloud.attributes}});
    };
    const attempt = lock('hot').target.handleSetRequest(0);
    await entered.promise;
    const before = await store.read();
    await store.update(s => {s.session.pairing = 'other';});
    resume.resolve();
    await assert.rejects(attempt, unavailable);
    const count = requests.length;
    await store.update(s => {delete s.session;});
    await assert.rejects(lock('cold').current.handleGetRequest(), unavailable);
    await assert.rejects(lock('cold').target.handleSetRequest(1), unavailable);
    await store.update(s => {s.session = before.session;});
    api.signalShutdown();
    await assert.rejects(lock('hot').target.handleSetRequest(0), unavailable);
    assert.equal(requests.length, count);
    assert.deepEqual(writes, []);
});

test('a cached legacy water purifier migrates by exact barcode, preserving its UUID and lock services', async t => {
    const {api, platform, start, lock, registered, updates, removed, bridge, writes} = await scenario(t);
    const {Service} = api.hap;
    const cached = new api.platformAccessory('Previous name', api.hap.uuid.generate(serial));
    cached.context = {deviceType: '001', deviceInfo: {barcode: serial, mbrSeq: 'PRIVATE_LEGACY'}};
    const cold = cached.addService(new Service.LockMechanism('Cold Water', 'cold'));
    const hot = cached.addService(new Service.LockMechanism('Hot Water', 'hot'));
    cached.addService(new Service.Valve('Old valve'));
    api.registerPlatformAccessories('homebridge-coway', 'Coway', [cached]);
    registered.length = 0;
    platform.configureAccessory(cached);
    await assert.rejects(lock('cold', cached).target.handleSetRequest(1), unavailable);
    await start();
    assert.deepEqual(registered, []);
    assert.deepEqual(removed, []);
    assert.deepEqual(updates, [cached]);
    assert.equal(cached.getServiceById(Service.LockMechanism, 'cold'), cold);
    assert.equal(cached.getServiceById(Service.LockMechanism, 'hot'), hot);
    assert.equal(cached.getService(Service.Valve), undefined);
    assert.equal(await lock('hot', cached).current.handleGetRequest(), 1);
    assert.equal(await hot.getCharacteristic(api.hap.Characteristic.Name).handleGetRequest(), 'Hot Water');
    assert.doesNotMatch(JSON.stringify(cached.context), /PRIVATE_|SYNTHETIC/);

    const restored = bridge();
    const copy = restored.api.platformAccessory.deserialize(JSON.parse(JSON.stringify(api.platformAccessory.serialize(cached))));
    restored.platform.configureAccessory(copy);
    await restored.start();
    assert.equal(copy.UUID, cached.UUID);
    assert.equal(copy.services.filter(s => s.UUID === Service.LockMechanism.UUID).length, 2);
    assert.equal(await restored.lock('cold', copy).current.handleGetRequest(), 0);
    assert.deepEqual(restored.registered, []);
    assert.deepEqual(restored.updates, []);
    assert.deepEqual(writes, []);
});

test('an old UUID with a different owner, type or missing identity stays unavailable', async t => {
    const {bridge, requests, writes} = await scenario(t);
    for (const context of [{ioCareBinding: 'other'}, {}, {deviceType: '004', deviceInfo: {barcode: serial}},
        {deviceType: '001', deviceInfo: {barcode: 'OTHER'}}]) {
        const {api, platform, start, lock, registered, updates, removed} = bridge();
        const cached = new api.platformAccessory('Fixture', api.hap.uuid.generate(serial));
        cached.addService(new api.hap.Service.LockMechanism('Hot Water', 'hot'));
        cached.context = context;
        platform.configureAccessory(cached);
        await start();
        assert.equal(registered.length + updates.length + removed.length, 0);
        await assert.rejects(lock('hot', cached).target.handleSetRequest(0), unavailable);
        assert.equal(cached.context, context);
    }
    assert.ok(requests.every(r => [places, listing].includes(r.url.pathname)));
    assert.deepEqual(writes, []);
});

test('strict family, category and place checks ignore unknown rows and find a supported device on page two', async t => {
    const {cloud, start, registered, requests, writes, status: pairing} = await scenario(t);
    const invalid = [
        {familyId: '99', categoryCode: 99}, {familyId: null}, {categoryCode: 1},
        {familyId: '01'}, {dvcSeq: 0}, {placeId: 43}, {isExternalPlatform: true}
    ].map((change, i) => ({...device, ...change, deviceSerial: 'UNKNOWN0000000000' + i}));
    invalid.push({...device, deviceSerial: '../unsafe'});
    cloud.places = page([{...home, deviceCnt: invalid.length + 1}]);
    cloud.devices = n => page(n === 1 ? invalid : [device], {page: n, limit: invalid.length,
        total_record: invalid.length + 1, total_page: 2});
    await start();
    assert.equal((await pairing()).discovery, 'supported');
    assert.equal(registered.length, 1);
    assert.deepEqual(requests.map(r => r.url.pathname), [places, listing, listing, connection, status]);
    assert.deepEqual(writes, []);
});

test('a duplicated serial or conflicting count invalidates all candidates before any status or control call', async t => {
    const {cloud, bridge, requests, status: pairing} = await scenario(t);
    cloud.places = page([{...home, deviceCnt: 2}]);
    for (const rows of [[device, {...device, dvcSeq: 502}], [device]]) {
        cloud.devices = () => page(rows);
        const {start, registered} = bridge();
        await start();
        assert.equal((await pairing()).discovery, 'incomplete');
        assert.equal(registered.length, 0);
    }
    assert.deepEqual(requests.map(r => r.url.pathname), [places, listing, places, listing]);
});

test('HTTPS rejects unsupported controls, targets and method combinations before opening a socket', async t => {
    const request = t.mock.method(https, 'request', () => {throw Error('unexpected network call');});
    const base = {bearer: 'token', region: 'KOR'};
    const command = {deviceType: DeviceType.DRIVER_WATER_PURIFIER, setting: {channel: 'cold', secured: true}};
    for (const [path, options] of [
        [control, {}], [control, {command: {deviceType: DeviceType.DRIVER_WATER_PURIFIER, setting: {channel: 'valve', secured: false}}}],
        [control, {command: {deviceType: DeviceType.DRIVER_WATER_PURIFIER, setting: {channel: 'hot', secured: 'false'}}}], [control, {command, form: {}}],
        [control + '?other=1', {command}], [control.replace(serial, 'bad'), {command}],
        [control.replace('42', '9007199254740993'), {command}],
        [control.replace('control-status', 'control-param'), {command}],
        [status, {command}], [connection, {command}], [listing, {command}],
        [places, {command}], [status + '?foo', {}], [connection.replace(serial, '..'), {}]
    ]) await assert.rejects(async () => send(IOCARE + path, {...base, ...options}), /Invalid/);
    await assert.rejects(async () => send('https://example.org' + control, {...base, command}), /Invalid/);
    assert.equal(request.mock.callCount(), 0);
});

test('rediscovery disables a missing device, then restores the same accessory without duplicate registration', async t => {
    const {cloud, start, registered, removed, lock, writes, requests, status: pairing} = await scenario(t);
    const realTimeout = global.setTimeout;
    const now = Date.now();
    let next;
    t.mock.method(global, 'setTimeout', (fn, delay, ...args) => {
        if (delay === 30000 || delay === 60000) {
            next = fn;
            return;
        }
        return realTimeout(fn, delay, ...args);
    });
    await start();
    assert.equal(registered.length, 1);
    const hot = lock('hot').target;
    cloud.places = page([{...home, deviceCnt: 0}]);
    cloud.devices = () => page([]);
    let clock = now + 301000;
    t.mock.method(Date, 'now', () => clock);
    await next();
    assert.equal((await pairing()).discovery, 'empty');
    const count = requests.length;
    await assert.rejects(hot.handleSetRequest(0), unavailable);
    assert.equal(requests.length, count);
    cloud.places = page([home]);
    cloud.devices = () => page([device]);
    clock += 301000;
    await next();
    assert.equal(registered.length, 1);
    assert.deepEqual(removed, []);
    assert.equal(await hot.handleGetRequest(), 1);
    assert.equal((await pairing()).discovery, 'supported');
    assert.deepEqual(writes, []);
});

test('an error alongside lock attributes cannot authorize an unlock or confirm a command', async t => {
    const {start, cloud, writes, lock, driver} = await scenario(t);
    await start();
    const hot = lock('hot');
    const statusInfo = {attributes: cloud.attributes};
    for (const response of [
        {...success({statusInfo}), header: {error_code: 'offline'}},
        success({statusInfo, header: {error_code: 'unavailable'}}),
        {...success({statusInfo}), error: 'offline'}
    ]) {
        cloud.status = () => response;
        await assert.rejects(hot.target.handleSetRequest(0), unavailable);
        await assert.rejects(hot.current.handleGetRequest(), unavailable);
    }
    assert.deepEqual(writes, []);
    cloud.status = () => success({statusInfo, header: writes.length ? {error_code: 'offline'} : {}});
    await driver().refresh();
    assert.equal(await hot.current.handleGetRequest(), 1);
    await assert.rejects(hot.target.handleSetRequest(0), unavailable);
    await assert.rejects(hot.current.handleGetRequest(), unavailable);
    assert.equal(writes.length, 1);
});
