const test = require('node:test');
const assert = require('node:assert/strict');
const {scenario, device, airDevice, control, airControl, unavailable} = require('./iocare-fixtures');

test('new models sharing an arbitrary product code use their own family drivers and commands', async t => {
    const s = await scenario(t, [
        {...device, productModel: 'Future Model A', modelCode: 'SAME'},
        {...airDevice, productModel: 'Future Model B', modelCode: 'SAME'}
    ]);
    await s.start();
    const {Service: S, Characteristic: C} = s.api.hap;
    assert.equal((await s.status()).discovery, 'mixed');
    assert.equal(s.registered.length, 2);
    const [water, air] = s.registered;
    assert.equal(water.getService(S.AccessoryInformation).getCharacteristic(C.Model).value, 'Future Model A');
    assert.equal(air.getService(S.AccessoryInformation).getCharacteristic(C.Model).value, 'Future Model B');
    assert.equal(air.getService(S.LockMechanism), undefined);
    assert.equal(water.getService(S.AirPurifier), undefined);
    assert.deepEqual(s.writes, []);
    await s.lock('hot', water).target.handleSetRequest(0);
    await air.getService(S.AirPurifier).getCharacteristic(C.Active).handleSetRequest(0);
    assert.deepEqual(s.writes.map(w => [w.path, w.command.attributes]), [
        [control, {'0003': '1'}], [airControl, {'0001': '0'}]
    ]);
});

test('neither product codes nor display names are required to discover a purifier', async t => {
    const rows = [airDevice, device].map(row =>
        ({...row, productModel: undefined, modelCode: undefined, dvcNick: ' '}));
    const s = await scenario(t, rows);
    await s.start();
    const {Service: S, Characteristic: C} = s.api.hap;
    const [air, water] = s.registered;
    assert.deepEqual(s.registered.map(item => item.displayName), ['Coway Air Purifier', 'Coway Water Purifier']);
    assert.equal(await air.getService(S.AirPurifier).getCharacteristic(C.Active).handleGetRequest(), 1);
    assert.equal(await s.lock('cold', water).current.handleGetRequest(), 0);
    assert.deepEqual(s.writes, []);
});

test('family membership alone cannot authorize a command on an incompatible status layout', async t => {
    const s = await scenario(t, [device, airDevice]);
    await s.start();
    const {Service: S, Characteristic: C} = s.api.hap;
    const [water, air] = s.registered;
    const purifier = air.getService(S.AirPurifier);
    for (const attributes of [{'0001': 0}, {'0001': 1, '0002': 37, '0003': 2},
        {'0001': 1, '0002': 5, '0003': 37}]) {
        s.cloud.air = attributes;
        await assert.rejects(purifier.getCharacteristic(C.Active).handleSetRequest(1 - attributes['0001']), unavailable);
        await assert.rejects(purifier.getCharacteristic(C.RotationSpeed).handleSetRequest(50), unavailable);
    }
    s.cloud.attributes = {'0003': 2};
    await assert.rejects(s.lock('hot', water).target.handleSetRequest(0), unavailable);
    s.cloud.attributes = {'0002': 1};
    await assert.rejects(s.lock('cold', water).target.handleSetRequest(1), unavailable);
    assert.deepEqual(s.writes, []);
});

test('a registered device type accepts only its own command format', () => {
    const {encodeControl} = require('../dist/accessories/iocare-profiles');
    const {DeviceType} = require('../dist/enumerations');
    const air = {key: '0001', value: '1'};
    const water = {channel: 'hot', secured: false};
    for (const [deviceType, setting] of [[DeviceType.DRIVER_WATER_PURIFIER, air],
        [DeviceType.MARVEL_AIR_PURIFIER, water], ['unknown', air], [undefined, water]]) {
        assert.throws(() => encodeControl({deviceType, setting}), /Invalid/);
    }
});
