const test = require('node:test');
const {EventEmitter} = require('node:events');
const https = require('node:https');
const {dirname, join} = require('node:path');
const {pathToFileURL} = require('node:url');
const {format} = require('node:util');
const {fixture, clientId} = require('./fixtures');
const {CowayPlatform} = require('../dist/coway-platform');

let HomebridgeAPI;
test.before(async () => {
    const path = join(dirname(require.resolve('homebridge')), 'api.js');
    ({HomebridgeAPI} = await import(pathToFileURL(path).href));
});

const serial = 'SYNTHETIC000000001';
const device = {
    placeId: 42, dvcSeq: 501, categoryCode: 2, familyId: '02', deviceSerial: serial,
    productModel: 'CHP-7210N', modelCode: '02F9K', dvcNick: 'Kitchen', isExternalPlatform: null
};
const airSerial = 'SYNTHETIC000000002';
const airDevice = {
    placeId: 42, dvcSeq: 502, categoryCode: 1, familyId: '01', deviceSerial: airSerial,
    productModel: 'AP-1521B', modelCode: '02FBY', dvcNick: 'Office', isExternalPlatform: null
};
const home = {placeId: 42, countryCode: 'KR', timezoneId: 'Asia/Seoul', region: 'KOR', deviceCnt: 1};
const places = '/api/v1/com/places';
const listing = places + '/42/devices';
const connection = '/api/v1/com/devices/' + serial + '/connection';
const status = '/api/v1/com/devices/' + serial + '/status';
const control = listing + '/' + serial + '/control-status';
const airConnection = connection.replace(serial, airSerial);
const airStatus = status.replace(serial, airSerial);
const airControl = control.replace(serial, airSerial);
const sensor = '/api/v1/com/devices/' + airSerial + '/sensor';
const success = data => ({code: 'S1000', data});
const page = (content, extra = {}) => success({content, page: {
    total_record: content.length, total_page: content.length ? 1 : 0, page: 1, limit: 20, ...extra
}});
const unavailable = code => code === -70402;

async function scenario(t, rows = [device]) {
    const session = fixture(t);
    await session.pair();
    const requests = [], writes = [], logs = [];
    const cloud = {
        places: page([{...home, deviceCnt: rows.length}]), devices: () => page(rows), connected: true,
        airConnected: true,
        air: {'0001': 1, '0002': 1, '0003': 2, '0007': 0, '0031': 2, '002F': 3},
        sensors: {'0001': 7, '0002': 32, vocs: '52', temperature: '23.5', humidity: 55},
        airCommand({attributes}) {
            Object.assign(this.air, attributes);
            if ('0003' in attributes) this.air['0002'] = 0;
            if (attributes['0001'] === '0') this.air['0003'] = 99;
            if (attributes['0001'] === '1') this.air['0003'] = 1;
            return success({});
        },
        airStatus() {return success({statusInfo: {attributes: this.air}});},
        attributes: {'0002': 1, '0003': 2, '0005': 0, '000D': 260, '0014': 0},
        command(body) {
            for (const [key, value] of Object.entries(body.attributes)) this.attributes[key] = Number(value);
            return success({});
        },
        status() {return success({statusInfo: {attributes: this.attributes}});}
    };
    // Exercise the real HTTPS request builder, with no path to the network.
    t.mock.method(https, 'request', (url, options, respond) => {
        const req = new EventEmitter();
        req.end = async data => {
            try {
                const path = url.pathname;
                requests.push({url, options, data});
                let body, code = 200;
                if (options.method === 'POST') {
                    const command = JSON.parse(data);
                    writes.push({path, command});
                    if (path === control) body = await cloud.command(command);
                    else if (path === airControl) body = await cloud.airCommand(command);
                    else throw Error('Unexpected command target');
                    code = cloud.postStatus ?? 200;
                } else if (path === places) body = cloud.places;
                else if (path === listing) body = cloud.devices(Number(url.searchParams.get('pageIndex')));
                else if (path === connection) body = success({isConnection: cloud.connected});
                else if (path === status) body = await cloud.status();
                else if (path === airConnection) body = success({isConnection: cloud.airConnected});
                else if (path === airStatus) body = await cloud.airStatus();
                else if (path === sensor) {
                    code = cloud.sensorStatus ?? 200;
                    body = success({sensorInfo: {attributes: cloud.sensors}});
                } else throw Error('Unexpected request');
                const res = new EventEmitter();
                res.statusCode = code;
                respond(res);
                if (body !== undefined) res.emit('data', Buffer.from(JSON.stringify(body)));
                res.emit('end');
            } catch (e) {
                req.emit('error', e);
            } finally {
                req.emit('close');
            }
        };
        return req;
    });

    function bridge() {
        const api = new HomebridgeAPI();
        api.user = {storagePath: () => session.root};
        const log = (...args) => logs.push(format(...args));
        const config = {platform: 'Coway', authMode: 'device', clientId, region: 'KOR'};
        const platform = new CowayPlatform({info: log, warn: log, debug: log, error: log}, config, api);
        const registered = [], updates = [], removed = [];
        api.on('registerPlatformAccessories', items => registered.push(...items));
        api.on('updatePlatformAccessories', items => updates.push(...items));
        api.on('unregisterPlatformAccessories', items => removed.push(...items));
        t.after(() => api.signalShutdown());
        const start = async () => {
            for (const launch of api.listeners('didFinishLaunching')) await launch();
        };
        const lock = (channel, item = registered[0]) => {
            const service = item.getServiceById(api.hap.Service.LockMechanism, channel);
            return {
                current: service.getCharacteristic(api.hap.Characteristic.LockCurrentState),
                target: service.getCharacteristic(api.hap.Characteristic.LockTargetState)
            };
        };
        return {api, platform, registered, updates, removed, start, lock,
            driver: (id = serial) => platform.purifiers.get(api.hap.uuid.generate(id))};
    }
    return {...session, requests, writes, logs, cloud, bridge, ...bridge()};
}

module.exports = {scenario, serial, device, home, places, listing, connection, status, control, success, page,
    unavailable, airSerial, airDevice, airConnection, airStatus, airControl, sensor};
