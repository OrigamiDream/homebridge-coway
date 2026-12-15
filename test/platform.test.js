const test = require('node:test');
const assert = require('node:assert/strict');
const { format } = require('node:util');
const { HomebridgeAPI } = require('homebridge/lib/api');
const { clientId, fixture, IOCARE, ok } = require('./fixtures');
const http = require('../dist/auth/http');
const { CowayService } = require('../dist/coway');
const { MarvelAirPurifier } = require('../dist/accessories/air-purifiers/marvel-air-purifier');
const { EndpointPath } = require('../dist/enumerations');
const plugin = require('..');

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
        api[method] = () => changes.push(method);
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

for (const [name, ids, overlap] of [
    ['partial inventory', ['AA'], 1], ['all IDs matching', ['AA', 'BB'], 2],
    ['different inventory', ['C'], 0], ['empty', [], 0], ['unknown shape', null, null]
]) {
    test('Homebridge launch preserves both cached UUIDs and blocks writes for ' + name, async t => {
        const {root, pair} = fixture(t);
        await pair();
        const config = {platform: 'Coway', authMode: 'device', clientId, username: 'unused', password: 'unused'};
        const {cached, calls, changes, finish, log, legacy} = launch(t, root, config, url => {
            if (url.endsWith('/places')) return ok({data: [{placeId: 'test place'}]});
            return ok(ids ? ids.map(deviceId => ({deviceId})) : {deviceInfos: []});
        });
        await finish();
        assert.equal(legacy.mock.callCount(), 0);
        assert.deepEqual(calls.map(c => c.url), [
            IOCARE + '/api/v1/com/places', IOCARE + '/api/v1/com/places/test%20place/devices'
        ]);
        assert.ok(calls.every(c => c.options.bearer === 'PRIVATE_ACCESS' && !c.options.form));
        assert.deepEqual(changes, []);
        for (const {item, active, before} of cached) {
            assert.equal(JSON.stringify([item.UUID, item.context]), before);
            await assert.rejects(active.handleSetRequest(1), err => err === -70402);
            await assert.rejects(active.handleGetRequest(), err => err === -70402);
        }
        assert.equal(calls.length, 2);
        assert.doesNotMatch(log.join(' '), /PRIVATE_|unused|synthetic-ui-client/);
        if (ids) assert.match(log.join(' '), new RegExp(overlap + ' overlapping 2 cached'));
        else assert.match(log.join(' '), /unsupported/);
    });
}

test('unpaired startup is idle, never silently falls back, and shutdown clears timers', async t => {
    const {root} = fixture(t);
    const {api, finish, calls, changes, legacy, log} = launch(t, root,
        {authMode: 'device', clientId, username: 'unused', password: 'unused'});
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
