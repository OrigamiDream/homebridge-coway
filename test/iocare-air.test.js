const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const {IOCARE, gate} = require('./fixtures');
const {DeviceType} = require('../dist/enumerations');
const {send} = require('../dist/auth/http');
const {scenario, device, places, listing, control, success, page, unavailable,
    airSerial, airDevice, airConnection, airStatus, airControl, sensor} = require('./iocare-fixtures');

function controls(api, item) {
    const {Characteristic: C, Service: S} = api.hap;
    const get = (type, char) => item.getService(type)?.getCharacteristic(char);
    return {
        power: get(S.AirPurifier, C.Active),
        current: get(S.AirPurifier, C.CurrentAirPurifierState),
        target: get(S.AirPurifier, C.TargetAirPurifierState),
        speed: get(S.AirPurifier, C.RotationSpeed),
        light: get(S.Lightbulb, C.On),
        brightness: get(S.Lightbulb, C.Brightness),
        quality: get(S.AirQualitySensor, C.AirQuality),
        pm25: get(S.AirQualitySensor, C.PM2_5Density),
        pm10: get(S.AirQualitySensor, C.PM10Density),
        voc: get(S.AirQualitySensor, C.VOCDensity),
        temperature: get(S.TemperatureSensor, C.CurrentTemperature),
        humidity: get(S.HumiditySensor, C.CurrentRelativeHumidity)
    };
}

async function setup(t) {
    const s = await scenario(t, [airDevice]);
    await s.start();
    return {...s, ...controls(s.api, s.registered[0]), poll: () => s.driver(airSerial).refresh()};
}

function expectWrites(writes, attributes) {
    assert.deepEqual(writes, attributes.map(row => ({
        path: airControl, command: {attributes: row, isMultiControl: false, refreshFlag: false}
    })));
}

test('MARVEL discovery binds HomeKit services and reads controls separately from environmental sensors', async t => {
    const s = await setup(t);
    const {Characteristic: C, Service: S} = s.api.hap;
    assert.equal((await s.status()).discovery, 'air');
    assert.equal(s.registered.length, 1);
    const [item] = s.registered;
    assert.equal(item.UUID, s.api.hap.uuid.generate(airSerial));
    assert.equal(item.getService(S.AccessoryInformation).getCharacteristic(C.Model).value, 'AP-1521B');
    assert.equal(item.getService(S.LockMechanism), undefined);
    assert.deepEqual(s.requests.map(r => r.url.pathname), [places, listing, airConnection, airStatus, sensor]);
    assert.ok(s.requests.every(({url, options, data}) => url.origin === IOCARE && options.method === 'GET' &&
        options.headers.region === 'KOR' && options.headers.Authorization === 'Bearer PRIVATE_ACCESS' && !data));
    assert.equal(await s.power.handleGetRequest(), C.Active.ACTIVE);
    assert.equal(await s.current.handleGetRequest(), C.CurrentAirPurifierState.PURIFYING_AIR);
    assert.equal(await s.target.handleGetRequest(), C.TargetAirPurifierState.AUTO);
    assert.equal(await s.speed.handleGetRequest(), 50);
    assert.equal(await s.light.handleGetRequest(), true);
    assert.ok(Math.abs(await s.brightness.handleGetRequest() - 200 / 3) < 0.1);
    assert.equal(await s.quality.handleGetRequest(), C.AirQuality.FAIR);
    assert.equal(await s.pm25.handleGetRequest(), 7);
    assert.equal(await s.pm10.handleGetRequest(), 32);
    assert.equal(await s.voc.handleGetRequest(), 52);
    assert.equal(await s.humidity.handleGetRequest(), 55);
    assert.equal(await s.temperature.handleGetRequest(), 23.5);
    s.cloud.air = {'0001': '0', '0002': '0', '0003': '99', '0007': '0', '0031': '3'};
    await s.poll();
    assert.equal(s.current.value, C.CurrentAirPurifierState.INACTIVE);
    assert.equal(s.quality.value, C.AirQuality.UNKNOWN);
    assert.equal(s.power.value, 0);
    assert.equal(s.speed.value, 0);
    assert.equal(s.light.value, false);
    assert.equal(s.brightness.value, 0);
    await assert.rejects(s.pm25.handleGetRequest(), unavailable);
    assert.equal(s.requests.at(-1).url.pathname, airStatus);
    assert.deepEqual(s.writes, []);
    assert.doesNotMatch(s.logs.join(' ') + JSON.stringify(item.context), /SYNTHETIC|PRIVATE_|Office/);
});

test('six fan levels use the MARVEL speed and preset registers, including auto to manual at the same speed', async t => {
    const s = await setup(t);
    const {Characteristic: C} = s.api.hap;
    await s.target.handleSetRequest(C.TargetAirPurifierState.MANUAL);
    await s.target.handleSetRequest(C.TargetAirPurifierState.MANUAL);
    for (let level = 1; level <= 6; level++) {
        const percent = level * 100 / 6;
        await s.speed.handleSetRequest(percent);
        assert.ok(Math.abs(await s.speed.handleGetRequest() - percent) < 0.1);
        assert.equal(await s.target.handleGetRequest(), C.TargetAirPurifierState.MANUAL);
        if (level === 1) assert.equal(s.current.value, C.CurrentAirPurifierState.IDLE);
    }
    await s.target.handleSetRequest(C.TargetAirPurifierState.AUTO);
    await s.target.handleSetRequest(C.TargetAirPurifierState.AUTO);
    expectWrites(s.writes, [{'0003': '2'}, {'0002': '2'}, {'0003': '1'}, {'0003': '2'},
        {'0003': '3'}, {'0002': '5'}, {'0002': '9'}, {'0002': '1'}]);
});

test('power, display and brightness changes wait for readback between steps and never replay a no-op', async t => {
    const s = await setup(t);
    await s.power.handleSetRequest(0);
    await s.power.handleSetRequest(0);
    await s.speed.handleSetRequest(50);
    await s.light.handleSetRequest(false);
    await s.brightness.handleSetRequest(100);
    await s.brightness.handleSetRequest(0);
    await s.speed.handleSetRequest(0);
    await s.light.handleSetRequest(true);
    await s.brightness.handleSetRequest(100 / 3);
    assert.equal(s.light.value, true);
    assert.equal(s.power.value, 1);
    expectWrites(s.writes, [{'0001': '0'}, {'0001': '1'}, {'0003': '2'}, {'0007': '3'}, {'0007': '0'},
        {'0031': '3'}, {'0007': '3'}, {'0001': '0'}, {'0001': '1'}, {'0007': '0'}, {'0031': '1'}]);
    for (const [i, request] of s.requests.entries()) {
        if (request.options.method !== 'POST') continue;
        assert.equal(request.options.headers['Content-Type'], 'application/json');
        assert.equal(s.requests[i + 1].url.pathname, airConnection);
        assert.equal(s.requests[i + 2].url.pathname, airStatus);
    }
});

test('missing or denied optional sensors never invent values or take down controls', async t => {
    const s = await setup(t);
    const {AirQuality} = s.api.hap.Characteristic;
    s.cloud.sensors = {'0001': -1, '0002': '', temperature: '21 C', humidity: 101, vocs: null};
    await s.poll();
    for (const c of [s.pm25, s.pm10, s.voc, s.temperature, s.humidity]) {
        await assert.rejects(c.handleGetRequest(), unavailable);
    }
    assert.equal(await s.quality.handleGetRequest(), AirQuality.FAIR);
    s.cloud.air['000E'] = '4';
    s.cloud.sensorStatus = 403;
    await s.poll();
    assert.equal(await s.quality.handleGetRequest(), AirQuality.POOR);
    assert.equal(await s.power.handleGetRequest(), 1);
    s.cloud.sensorStatus = 401;
    await s.poll();
    assert.equal(await s.light.handleGetRequest(), true);
    s.cloud.sensorStatus = 200;
    s.cloud.sensors = {PM25_IDX: '0', PM10_IDX: '0', humidity: 0, temperature: 0, vocs: 0};
    await s.poll();
    assert.equal(await s.quality.handleGetRequest(), AirQuality.EXCELLENT);
    for (const c of [s.pm25, s.pm10, s.voc, s.temperature, s.humidity]) assert.equal(await c.handleGetRequest(), 0);
    assert.deepEqual(s.writes, []);
});

test('offline startup adds optional services on recovery and blocks writes on malformed or stale data', async t => {
    const s = await scenario(t, [airDevice]);
    s.cloud.airConnected = false;
    await s.start();
    const item = s.registered[0];
    assert.equal(item.getService(s.api.hap.Service.Lightbulb), undefined);
    const power = item.getService(s.api.hap.Service.AirPurifier).getCharacteristic(s.api.hap.Characteristic.Active);
    await assert.rejects(power.handleGetRequest(), unavailable);
    await assert.rejects(power.handleSetRequest(1), unavailable);
    s.cloud.airConnected = true;
    await s.driver(airSerial).refresh();
    const c = controls(s.api, item);
    assert.equal(await c.temperature.handleGetRequest(), 23.5);
    assert.equal(await c.light.handleGetRequest(), true);
    s.cloud.air['0001'] = false;
    await assert.rejects(power.handleSetRequest(0), unavailable);
    s.cloud.air['0001'] = 1;
    await s.driver(airSerial).refresh();
    await s.store.update(state => {state.session.pairing = 'replacement';});
    await assert.rejects(power.handleGetRequest(), unavailable);
    await assert.rejects(power.handleSetRequest(0), unavailable);
    assert.deepEqual(s.writes, []);
});

test('a failed air command is never replayed, even if it is the first step of a multi-setting request', async t => {
    const s = await setup(t);
    s.cloud.air['0001'] = 0;
    s.cloud.postStatus = 401;
    await assert.rejects(s.speed.handleSetRequest(50), unavailable);
    expectWrites(s.writes, [{'0001': '1'}]);
    await assert.rejects(s.power.handleGetRequest(), unavailable);
    await s.poll();
    assert.equal(await s.power.handleGetRequest(), 1);
});

test('late status after a shutdown cannot send a queued command or publish stale values', async t => {
    const s = await setup(t);
    const entered = gate(), resume = gate();
    s.cloud.airStatus = async () => {
        entered.resolve();
        await resume.promise;
        return success({statusInfo: {attributes: s.cloud.air}});
    };
    const refresh = s.poll();
    await entered.promise;
    const attempt = s.light.handleSetRequest(false);
    s.api.signalShutdown();
    resume.resolve();
    await Promise.all([refresh, assert.rejects(attempt, unavailable)]);
    assert.deepEqual(s.writes, []);
});

test('mixed households route identical register numbers to the correct serial and isolate failures', async t => {
    const s = await scenario(t, [device, airDevice]);
    await s.start();
    assert.equal((await s.status()).discovery, 'mixed');
    assert.equal(s.registered.length, 2);
    const [water, air] = s.registered;
    const c = controls(s.api, air);
    await c.speed.handleSetRequest(100);
    await s.lock('cold', water).target.handleSetRequest(1);
    assert.deepEqual(s.writes.map(w => [w.path, w.command.attributes]), [
        [airControl, {'0002': '9'}], [control, {'0002': '0'}]
    ]);
    s.cloud.airConnected = false;
    await Promise.all([s.driver(airSerial).refresh(), s.driver().refresh()]);
    await assert.rejects(c.power.handleGetRequest(), unavailable);
    assert.equal(await s.lock('cold', water).current.handleGetRequest(), 1);
    assert.equal(s.writes.length, 2);
});

test('MARVEL can migrate its old UUID, survive a cache restart, and reject a conflicting water binding', async t => {
    const s = await scenario(t, [{...airDevice, productModel: 'AP-1521B-WT', modelCode: '02FCY'}]);
    const {Service: S} = s.api.hap;
    const item = new s.api.platformAccessory('Old purifier', s.api.hap.uuid.generate(airSerial));
    item.context = {deviceType: '004', deviceInfo: {barcode: airSerial, dvcModel: 'AP-1521B-WT'}};
    const existing = item.addService(new S.AirPurifier('Air'));
    item.addService(new S.Lightbulb('Light'));
    s.api.registerPlatformAccessories('homebridge-coway', 'Coway', [item]);
    s.registered.length = 0;
    s.platform.configureAccessory(item);
    await s.start();
    assert.deepEqual(s.registered, []);
    // Save the migrated binding, then the optional services added by the first successful poll.
    assert.deepEqual(s.updates, [item, item]);
    assert.equal(item.getService(S.AirPurifier), existing);
    assert.equal(await controls(s.api, item).power.handleGetRequest(), 1);

    const saved = JSON.stringify(s.api.platformAccessory.serialize(item));
    const restored = s.bridge();
    const copy = restored.api.platformAccessory.deserialize(JSON.parse(saved));
    restored.platform.configureAccessory(copy);
    await restored.start();
    assert.equal(copy.UUID, item.UUID);
    assert.equal(copy.services.length, item.services.length);
    assert.equal(await controls(restored.api, copy).brightness.handleGetRequest() > 0, true);
    assert.deepEqual(restored.registered, []);
    assert.deepEqual(restored.updates, []);

    const conflict = s.bridge();
    const wrong = conflict.api.platformAccessory.deserialize(JSON.parse(saved));
    conflict.platform.configureAccessory(wrong);
    s.cloud.devices = () => page([{...device, deviceSerial: airSerial}]);
    await conflict.start();
    assert.equal(wrong.getService(S.LockMechanism), undefined);
    await assert.rejects(controls(conflict.api, wrong).power.handleSetRequest(0), unavailable);
    assert.deepEqual(s.writes, []);
});

test('unsupported families, mismatched categories and external devices never enable controls', async t => {
    const rows = [{familyId: '99', categoryCode: 99}, {categoryCode: null}, {familyId: '02'}, {categoryCode: 2},
        {placeId: 222}, {isExternalPlatform: true}, {deviceSerial: '../status'}, {dvcSeq: -1}].map((fields, i) =>
        ({...airDevice, deviceSerial: 'UNKNOWN0000000000' + i, ...fields}));
    const s = await scenario(t, rows);
    await s.start();
    assert.equal((await s.status()).discovery, 'unmapped');
    assert.deepEqual(s.registered, []);
    assert.deepEqual(s.requests.map(r => r.url.pathname), [places, listing]);
});

test('air writes refuse arbitrary registers, modes, numeric values, and sensor routes before transport', async t => {
    const request = t.mock.method(https, 'request', () => { throw Error('unexpected network call'); });
    const opts = {bearer: 'token', region: 'KOR'};
    for (const [key, value] of [['0001', 1], ['0003', '99'], ['0002', '0'], ['0007', '2'],
        ['0005', '1'], ['0031', '0'], ['0031', '4'], ['0011', '2']]) {
        await assert.rejects(async () => send(IOCARE + airControl, {
            ...opts, command: {deviceType: DeviceType.MARVEL_AIR_PURIFIER, setting: {key, value}}
        }), /Invalid/);
    }
    const command = {deviceType: DeviceType.MARVEL_AIR_PURIFIER, setting: {key: '0001', value: '1'}};
    for (const path of [sensor, airStatus, airConnection, listing]) {
        await assert.rejects(async () => send(IOCARE + path, {...opts, command}), /Invalid/);
    }
    assert.equal(request.mock.callCount(), 0);
});

test('a delayed speed change and a concurrent poll require confirmed status and a single POST', async t => {
    const s = await setup(t);
    let reads = 0;
    s.cloud.airCommand = () => success({});
    s.cloud.airStatus = () => {
        if (s.writes.length && ++reads === 2) Object.assign(s.cloud.air, {'0002': 0, '0003': 3});
        return success({statusInfo: {attributes: s.cloud.air}});
    };
    await Promise.all([s.speed.handleSetRequest(200 / 3), s.poll()]);
    assert.ok(Math.abs(await s.speed.handleGetRequest() - 200 / 3) < 0.1);
    expectWrites(s.writes, [{'0003': '3'}]);
});

test('missing capabilities cannot trigger a wake or display change through cached controls', async t => {
    const s = await setup(t);
    s.cloud.air['0007'] = 3;
    delete s.cloud.air['0031'];
    await assert.rejects(s.brightness.handleSetRequest(100), unavailable);
    s.cloud.air = {'0001': 0};
    await assert.rejects(s.light.handleSetRequest(true), unavailable);
    s.cloud.air = {'0001': 1, '0002': 1, '0003': 'unknown'};
    await s.poll();
    await assert.rejects(s.current.handleGetRequest(), unavailable);
    await assert.rejects(s.speed.handleSetRequest(50), unavailable);
    assert.deepEqual(s.writes, []);
});

test('a missing brightness register cannot be used to switch off the display', async t => {
    const s = await setup(t);
    delete s.cloud.air['0031'];
    await assert.rejects(s.brightness.handleSetRequest(0), unavailable);
    assert.deepEqual(s.writes, []);
    await s.poll();
    assert.equal(await s.light.handleGetRequest(), true);
    await assert.rejects(s.brightness.handleGetRequest(), unavailable);
    await s.light.handleSetRequest(false);
    await assert.rejects(s.brightness.handleGetRequest(), unavailable);
    expectWrites(s.writes, [{'0007': '3'}]);
});

test('losing brightness after waking the purifier stops the display change', async t => {
    const s = await setup(t);
    Object.assign(s.cloud.air, {'0001': 0, '0003': 99, '0007': 3});
    const apply = s.cloud.airCommand;
    s.cloud.airCommand = function(command) {
        const result = apply.call(this, command);
        delete this.air['0031'];
        return result;
    };
    await assert.rejects(s.brightness.handleSetRequest(100), unavailable);
    expectWrites(s.writes, [{'0001': '1'}]);
});

test('Homebridge persists optional services discovered after registration only when the layout changes', async t => {
    const s = await scenario(t, [airDevice]);
    s.cloud.airConnected = false;
    await s.start();
    assert.deepEqual(s.updates, []);
    const [item] = s.registered;
    s.cloud.airConnected = true;
    const poll = () => s.driver(airSerial).refresh();
    await poll();
    assert.deepEqual(s.updates, [item]);
    await poll();
    assert.deepEqual(s.updates, [item]);
    assert.deepEqual(s.writes, []);
});
