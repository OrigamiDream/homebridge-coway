const test = require('node:test');
const assert = require('node:assert/strict');
const { format } = require('node:util');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { clientId, fixture, IOCARE, ok } = require('./fixtures');
const http = require('../dist/auth/http');
const { CowayService } = require('../dist/coway');
const { MarvelAirPurifier } = require('../dist/accessories/air-purifiers/marvel-air-purifier');
const { EndpointPath } = require('../dist/enumerations');
const plugin = require('..');

// Only the tests instantiate Homebridge's internal API. The plugin receives it from the host.
let HomebridgeAPI;
test.before(async () => {
    const path = join(dirname(require.resolve('homebridge')), 'api.js');
    ({HomebridgeAPI} = await import(pathToFileURL(path).href));
});

test('ES module and CommonJS entry points expose the same Coway initializer', async () => {
    const {default: initialize} = await import('homebridge-coway');
    assert.equal(initialize, plugin);
    assert.equal(initialize, require('homebridge-coway'));
});

function launch(t, root, config, response) {
    const api = new HomebridgeAPI();
    const log = [], changes = [], calls = [];
    let Platform;
    api.on('registerPlatform', (name, ctor) => {
        assert.equal(name, 'Coway');
        Platform = ctor;
    });
    plugin(api);
    api.user = {storagePath: () => root};
    t.mock.method(http, 'send', async (url, options) => {
        calls.push({url, options});
        return response(url, options);
    });
    const legacy = t.mock.method(CowayService.prototype, 'signIn', async () => undefined);
    for (const method of ['registerPlatformAccessories', 'unregisterPlatformAccessories', 'updatePlatformAccessories']) {
        api.on(method, () => changes.push(method));
    }
    const write = (...args) => log.push(format(...args));
    const platform = new Platform({debug: write, info: write, warn: write, error: write}, config, api);
    t.after(() => api.signalShutdown());
    const cached = ['AA', 'BB'].map(barcode => {
        const item = new api.platformAccessory('Fixture ' + barcode, api.hap.uuid.generate(barcode));
        item.context = {deviceType: '004', deviceInfo: {barcode, mbrSeq: 'owner', dvcModel: 'Test'},
            configured: true, indoorAirQuality: {}};
        const active = item.addService(api.hap.Service.AirPurifier)
            .getCharacteristic(api.hap.Characteristic.Active);
        const before = JSON.stringify([item.UUID, item.context]);
        platform.configureAccessory(item);
        return {item, before, active};
    });
    const finish = async () => {
        for (const listener of api.listeners('didFinishLaunching')) await listener();
    };
    return {api, cached, changes, calls, log, finish, legacy, platform};
}

const placesUrl = IOCARE + '/api/v1/com/places?countryCode=KR&langCd=ko&timezoneId=Asia%2FSeoul&pageIndex=1&pageSize=20';
const devicesUrl = id => IOCARE + '/api/v1/com/places/' + id + '/devices?pageIndex=1&pageSize=20';
const regional = {platform: 'Coway', authMode: 'device', clientId, region: 'KOR'};
const place = (placeId, deviceCnt = 0) => ({
    placeId, deviceCnt, region: 'KOR', countryCode: 'KR', timezoneId: 'Asia/Seoul'
});
function page(content, overrides = {}) {
    return ok({code: 'S1000', data: {content, page: {
        total_record: content.length, total_page: content.length ? 1 : 0,
        page: content.length ? 1 : 0, limit: content.length ? 20 : 0, ...overrides
    }}});
}

const zeroCounters = {total_record: 0, total_page: 0, limit: 0, page: 0, prev_page: 0, next_page: 0};
const noContent = {code: 'E9000', message: 'No Content', data: {content: [], page: zeroCounters}};

for (const [name, ids, expected, deviceReply] of [
    ['partial inventory', ['AA'], 'unmapped'], ['all IDs matching', ['AA', 'BB'], 'unmapped'],
    ['different inventory', ['C'], 'unmapped'], ['empty with zero page and limit', [], 'empty'],
    ['E9000 No Content on the first device page', [], 'empty', ok(noContent)],
    ['unknown shape', null, 'failed']
]) {
    test('Homebridge launch preserves both cached UUIDs and blocks writes for ' + name, async t => {
        const {root, pair, status} = fixture(t);
        await pair();
        const config = {...regional, username: 'unused', password: 'unused'};
        const {cached, calls, changes, finish, log, legacy} = launch(t, root, config, url => {
            if (url === placesUrl) return page([place(101, ids?.length ?? 0)]);
            if (deviceReply) return deviceReply;
            // Unverified nonempty rows must remain opaque, even if IDs appear to match.
            return ids ? page(ids.map(deviceId => ({deviceId}))) : ok({deviceInfos: []});
        });
        await finish();
        assert.equal(legacy.mock.callCount(), 0);
        assert.deepEqual(calls.map(c => c.url), [placesUrl, devicesUrl(101)]);
        assert.ok(calls.every(c => c.options.bearer === 'PRIVATE_ACCESS' && c.options.region === 'KOR' && !c.options.form));
        assert.deepEqual(changes, []);
        for (const {item, active, before} of cached) {
            assert.equal(JSON.stringify([item.UUID, item.context]), before);
            await assert.rejects(active.handleSetRequest(1), err => err === -70402);
            await assert.rejects(active.handleGetRequest(), err => err === -70402);
        }
        assert.equal(calls.length, 2);
        assert.deepEqual(await status(), {phase: 'connected', paired: true, bound: true, discovery: expected});
        assert.doesNotMatch(log.join(' '), /PRIVATE_|unused|synthetic-ui-client|101/);
        assert.match(log.join(' '), expected === 'empty' ? /zero devices/ :
            expected === 'unmapped' ? /unverified/ : /failed/);
    });
}

for (const region of [undefined, 'unverified']) {
    test('discovery requires explicit supported region selection: ' + region, async t => {
        const {root, pair} = fixture(t);
        await pair();
        const {calls, changes, finish, log, legacy} = launch(t, root, {...regional, region});
        await finish();
        assert.equal(legacy.mock.callCount(), 0);
        assert.deepEqual(calls, []);
        assert.deepEqual(changes, []);
        assert.match(log.join(' '), /Select a supported IoCare region/);
    });
}

test('place pagination advances once per page and checks every place before reporting empty', async t => {
    const {root, pair, status} = fixture(t);
    await pair();
    const second = placesUrl.replace('pageIndex=1', 'pageIndex=2');
    const pages = new Map([
        [placesUrl, page([place(11)], {total_record: 2, total_page: 2, limit: 1, next_page: 2})],
        [second, page([place(22)], {total_record: 2, total_page: 2, limit: 1, page: 2, prev_page: 1})],
        [devicesUrl(11), page([], {page: 1, limit: 20})], [devicesUrl(22), page([])]
    ]);
    const {calls, finish, changes} = launch(t, root, regional, url => pages.get(url));
    await finish();
    assert.deepEqual(calls.map(c => c.url), [...pages.keys()]);
    assert.deepEqual(changes, []);
    assert.equal((await status()).discovery, 'empty');
});

const repeated = page([place(1)], {total_record: 2, total_page: 2, limit: 1});
for (const [name, replies, outcome] of [
    ['no places', [page([])], 'no_places'],
    ['E9000 on places', [ok(noContent)], 'failed'],
    ['E9000 on later places page', [repeated, ok(noContent)], 'failed'],
    ['E9000 over HTTP error', [page([place(1)]), {status: 400, body: noContent}], 'failed'],
    ['E9000 count conflict', [page([place(1, 1)]), ok(noContent)], 'incomplete'],
    ...[
        ['wrong message', {...noContent, message: 'No content'}],
        ['missing data', {code: 'E9000', message: 'No Content'}],
        ['nonempty', {...noContent, data: {...noContent.data, content: [{}]}}],
        ['malformed content', {...noContent, data: {...noContent.data, content: ''}}],
        ['missing page', {...noContent, data: {content: []}}],
        ['missing counter', {...noContent, data: {content: [], page: {...zeroCounters, prev_page: undefined}}}],
        ['string counter', {...noContent, data: {content: [], page: {...zeroCounters, limit: '0'}}}],
        ...Object.keys(zeroCounters).map(field => ['nonzero ' + field,
            {...noContent, data: {content: [], page: {...zeroCounters, [field]: 1}}}])
    ].map(([name, body]) => ['E9000 ' + name, [page([place(1)]), ok(body)], 'failed']),
    ['HTTP failure', [{status: 400, body: {code: 'F1016', message: 'PRIVATE_ERROR'}}], 'failed'],
    ['business failure', [ok({...page([]).body, code: 'F1003', traceId: 'PRIVATE_TRACE'})], 'failed'],
    ['devices business failure', [page([place(1)]), ok({code: 'F1003', data: page([]).body.data})], 'failed'],
    ['missing page', [ok({code: 'S1000', data: {content: []}})], 'failed'],
    ['inconsistent empty page', [page([place(1)]), page([], {total_record: 1})], 'failed'],
    ['reported device count conflict', [page([place(1, 1)]), page([])], 'incomplete'],
    ['repeated page index', [repeated, repeated], 'failed'],
    ['duplicate place', [page([place(1), place(1)])], 'incomplete'],
    ['too many pages', [page([place(1)], {total_record: 6, total_page: 6, limit: 1})], 'incomplete'],
    ['unsafe integer', [page([place(Number.MAX_SAFE_INTEGER + 1)])], 'incomplete'],
    ['unexpected string ID', [page([place('../devices')])], 'incomplete'],
    ['wrong place region', [page([{...place(1), region: 'other'}])], 'incomplete']
]) {
    test('IoCare discovery distinguishes ' + name + ' from an empty device list', async t => {
        const {root, pair, status} = fixture(t);
        await pair();
        let index = 0;
        const {calls, finish, changes, log} = launch(t, root, regional, () => replies[index++]);
        await finish();
        assert.equal((await status()).discovery, outcome);
        assert.equal(calls.length, replies.length);
        assert.deepEqual(changes, []);
        assert.doesNotMatch(log.join(' '), /zero devices|PRIVATE_/);
    });
}

test('unpaired startup is idle, never silently falls back, and shutdown clears timers', async t => {
    const {root} = fixture(t);
    const {api, finish, calls, changes, legacy, log} = launch(t, root,
        {...regional, username: 'unused', password: 'unused'});
    await finish();
    api.signalShutdown();
    assert.equal(legacy.mock.callCount(), 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(changes, []);
    assert.match(log.join(' '), /reconnect/);
});

test('existing password config uses legacy only, page zero never removes or refreshes unmatched devices', async t => {
    const {root} = fixture(t);
    const {finish, calls, changes, legacy, log, platform, cached} = launch(t, root,
        {platform: 'Coway', username: 'legacy', password: 'fixture'});
    legacy.mock.mockImplementation(async () => ({accessToken: 'synthetic'}));
    const reads = [];
    t.mock.method(CowayService.prototype, 'executeIoCareGetPayload', async (endpoint, payload) => {
        reads.push(endpoint);
        if (endpoint.startsWith('/com/user-devices')) {
            assert.equal(payload.pageIndex, '0');
            return {data: {deviceInfos: [{...cached[0].item.context.deviceInfo, dvcTypeCd: '004'}]}};
        }
        if (endpoint.startsWith('/com/devices-conn')) return {data: []};
        if (endpoint.includes('/control')) return {data: {netStatus: true, controlStatus: {}}};
        return {data: {}};
    });
    await finish();
    assert.equal(legacy.mock.callCount(), 1);
    assert.match(log.join(' '), /retiring/);
    assert.equal(platform.accessories.length, 2);
    assert.ok(reads.some(path => path.includes('/AA/')));
    assert.ok(!reads.some(path => path.includes('/BB/')));
    await assert.rejects(cached[1].active.handleSetRequest(1), err => err === -70402);
    assert.equal(cached[0].item.context.configured, true);
    assert.deepEqual(changes, []);
    assert.deepEqual(calls, []);
});

test('water status updates the valve without writing to it, and a HomeKit lock change sends one command', async t => {
    const {root} = fixture(t);
    const {api, platform} = launch(t, root, {platform: 'Coway', username: 'legacy', password: 'fixture'});
    const {Service, Characteristic} = api.hap;
    const writes = t.mock.method(CowayService.prototype, 'executeSetPayloads', async () => {});
    t.mock.method(CowayService.prototype, 'executeIoCareGetPayload', async () => ({
        data: {netStatus: true, controlStatus: {'0002': '0', '0003': '1', '0014': '0', '000D': '21'}}
    }));
    await platform.addAccessory({barcode: 'WATER', dvcTypeCd: '001', dvcNick: 'Fixture', dvcModel: 'Test'});
    const driver = platform.accessories.at(-1);
    const item = driver.getPlatformAccessory();
    await driver.refresh(await driver.refreshDevice());
    const active = item.getService(Service.Valve).getCharacteristic(Characteristic.Active);
    assert.equal(active.value, Characteristic.Active.ACTIVE);
    const cold = item.getServiceById(Service.LockMechanism, 'cold').getCharacteristic(Characteristic.LockTargetState);
    assert.equal(await cold.handleGetRequest(), Characteristic.LockTargetState.SECURED);
    assert.equal(writes.mock.callCount(), 0);
    await cold.handleSetRequest(Characteristic.LockTargetState.UNSECURED);
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[1]), [[{key: '0002', value: '1'}]]);
});

test('air status never sends a light command when power is off, and HomeKit can turn power on', async t => {
    const {root} = fixture(t);
    const {api, platform} = launch(t, root, {platform: 'Coway', username: 'legacy', password: 'fixture'});
    const {Service, Characteristic} = api.hap;
    const writes = t.mock.method(CowayService.prototype, 'executeSetPayloads', async () => {});
    t.mock.method(CowayService.prototype, 'executeIoCareGetPayload', async path => ({
        data: path.includes('/control')
            ? {netStatus: true, controlStatus: {'0001': '0', '0003': '99', '0007': '0', '0031': '2'}}
            : {IAQ: {humidity: '44'}}
    }));
    await platform.addAccessory({barcode: 'AIR', dvcTypeCd: '004', dvcNick: 'Fixture', dvcModel: 'Test'});
    const driver = platform.accessories.at(-1);
    const item = driver.getPlatformAccessory();
    await driver.refresh(await driver.refreshDevice());
    const light = item.getService(Service.Lightbulb).getCharacteristic(Characteristic.On);
    assert.equal(await light.handleGetRequest(), false);
    const active = item.getService(Service.AirPurifier).getCharacteristic(Characteristic.Active);
    assert.equal(await active.handleGetRequest(), Characteristic.Active.INACTIVE);
    assert.equal(writes.mock.callCount(), 0);
    await active.handleSetRequest(Characteristic.Active.ACTIVE);
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[1]), [[{key: '0001', value: '1'}]]);
});

for (const dvcTypeCd of ['004', '001']) {
    test('offline legacy device ' + dvcTypeCd + ' retains its identity across a cache restart', async t => {
        const {root} = fixture(t);
        const config = {platform: 'Coway', username: 'legacy', password: 'fixture'};
        const first = launch(t, root, config);
        const device = {barcode: 'OFFLINE', dvcTypeCd, dvcNick: 'Fixture', dvcModel: 'Test', mbrSeq: 'owner'};
        t.mock.method(CowayService.prototype, 'executeIoCareGetPayload', async () => ({data: {netStatus: false}}));
        const registered = [];
        first.api.on('registerPlatformAccessories', items => registered.push(...items));
        await first.platform.addAccessory(device);
        assert.equal(registered.length, 1);

        const restored = launch(t, root, config);
        const serialized = first.api.platformAccessory.serialize(registered[0]);
        const cached = restored.api.platformAccessory.deserialize(JSON.parse(JSON.stringify(serialized)));
        restored.platform.configureAccessory(cached);
        await restored.platform.addAccessory(device);
        assert.deepEqual(restored.changes, []);
        assert.equal(cached.context.deviceType, dvcTypeCd);
        assert.equal(cached.context.deviceInfo.barcode, device.barcode);
        assert.equal(cached.context.configured, true);
        const {Service, Characteristic, HAPStatus} = restored.api.hap;
        const service = cached.getService(dvcTypeCd === '004' ? Service.AirPurifier : Service.Valve);
        const active = service.getCharacteristic(Characteristic.Active);
        const unavailable = err => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE;
        await assert.rejects(active.handleGetRequest(), unavailable);
        await assert.rejects(active.handleSetRequest(Characteristic.Active.ACTIVE), unavailable);
    });
}

test('a legacy cache entry missing its identity stays unavailable and reserves its UUID', async t => {
    const {root} = fixture(t);
    const {api, platform, changes} = launch(t, root, {platform: 'Coway', username: 'legacy', password: 'fixture'});
    const cached = new api.platformAccessory('Fixture', api.hap.uuid.generate('UNKNOWN'));
    const active = cached.addService(api.hap.Service.AirPurifier).getCharacteristic(api.hap.Characteristic.Active);
    platform.configureAccessory(cached);
    const reads = t.mock.method(CowayService.prototype, 'executeIoCareGetPayload', async () => ({data: {}}));
    await platform.addAccessory({barcode: 'UNKNOWN', dvcTypeCd: '004', dvcNick: 'Fixture', dvcModel: 'Test'});
    assert.equal(reads.mock.callCount(), 0);
    assert.deepEqual(changes, []);
    await assert.rejects(active.handleSetRequest(1), err => err === -70402);
});

test('missing optional sensors do not invalidate control status or yield negative infinity', async () => {
    const api = new HomebridgeAPI();
    const accessory = new api.platformAccessory('Fixture', api.hap.uuid.generate('AA'));
    const air = new MarvelAirPurifier({}, api, {barcode: 'AA'}, {}, accessory);
    await air.refresh({[EndpointPath.DEVICES_CONTROL]: {netStatus: true, controlStatus: {'0001': '1'}}});
    assert.deepEqual(accessory.context.filterInfos, []);
    assert.equal(accessory.context.indoorAirQuality.temperature, undefined);
    assert.equal(air.getIndoorAirQuality({IAQ: {humidity: 'bad'}}).humidity, undefined);
    accessory.context.controlInfo.on = true;
    assert.equal(air.getCurrentAirQuality(accessory.context), api.hap.Characteristic.AirQuality.UNKNOWN);
});

test('new saved configuration without a client override discovers using the bundled client', async t => {
    const {COWAY_PUBLIC_CLIENT_ID} = require('../dist/auth/public-client');
    const {root, store, pair} = fixture(t);
    await pair();
    await store.update(state => {
        state.binding.clientId = COWAY_PUBLIC_CLIENT_ID;
        state.session.clientId = COWAY_PUBLIC_CLIENT_ID;
    });
    const config = {platform: 'Coway', authMode: 'device', region: 'KOR'};
    const {finish, calls, legacy} = launch(t, root, config, () => page([]));
    await finish();
    assert.deepEqual(calls.map(c => c.url), [placesUrl]);
    assert.equal(legacy.mock.callCount(), 0);
});
