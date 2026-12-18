import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import register from '../index.js';
import { changesFor, InvalidSetting } from '../lib/temperature.js';

// Use the real platform accessory, HomeKit services, serialization and HAP
// handlers from the development installation. No bridge is published.
const { HomebridgeAPI } = await import(new URL('api.js', import.meta.resolve('homebridge')));
const account = { site: 'mysite', username: 'bridge@example.com', password: 'test password' };
const lobby = {
  name: 'Lobby', serialNo: 'AAA-111', modelNo: 'TC4', version: '3.20',
  system: 'Heat', runStatus: 'Heat-Stage1', status: 'Occupied', statusDisplay: 'Heating',
  temperatureFormat: 'Fahrenheit', heatSetting: '68', coolSetting: '74', temperature: '70.5',
  minHeatSetting: '55', maxHeatSetting: '72', minCoolSetting: '70', maxCoolSetting: '85',
  frontKeypad: 'On', fan: 'Auto', humidity: '40', co2Level: '900', co2Setting: '800',
};
const office = {
  ...lobby, name: 'Office', serialNo: 'BBB-222', system: 'Auto', runStatus: 'Off',
  temperatureFormat: 'Celsius', heatSetting: '19', coolSetting: '24', temperature: '21.5',
  minHeatSetting: '15', maxHeatSetting: '23', minCoolSetting: '20', maxCoolSetting: '30',
  humidity: '0', co2Level: '0', frontKeypad: '',
};
const result = rows => '<result>' + rows.map(row => '<Thermostat>' + Object.entries(row)
  .map(([key, value]) => `<${key}>${value}</${key}>`).join('') + '</Thermostat>').join('') +
  '<success>1</success></result>';

function setup(t, options = {}) {
  const api = new HomebridgeAPI();
  const calls = [], logs = [], added = [], removed = [];
  const log = Object.fromEntries(['error', 'warn', 'info'].map(k => [k, line => logs.push(line)]));
  const fake = { rows: [{ ...lobby }, { ...office }] };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const params = Object.fromEntries(body);
    calls.push({ host: new URL(url).host, ...params });
    if (fake.fail) return new Response('error', { status: 503 });
    if (params.request === 'get') return new Response(fake.wait ? await fake.wait : result(fake.rows));
    if (fake.reject) return new Response('<result><success>0</success><message>Value out of range</message></result>');
    const row = fake.rows.find(r => params.selection === `serialNo:${r.serialNo};`);
    assert.ok(row);
    for (const pair of params.value.split(';').filter(Boolean)) {
      const [key, value] = pair.split(':');
      row[key] = value;
    }
    return new Response(result([]));
  });
  let Platform;
  api.on('registerPlatform', (name, ctor) => { assert.equal(name, 'PelicanWireless'); Platform = ctor; });
  api.on('registerPlatformAccessories', list => added.push(...list));
  api.on('unregisterPlatformAccessories', list => removed.push(...list));
  register(api);
  const platform = new Platform(log, { sites: options.sites ?? [account] }, api);
  const site = [...platform.sites.values()][0];
  const start = async () => { api.emit('didFinishLaunching'); await tick(); };
  const { Characteristic: C, Service: S, HAPStatus: status } = api.hap;
  const get = (type, serial = lobby.serialNo, service = S.Thermostat) =>
    site.devices.get(serial).accessory.getService(service).getCharacteristic(type);
  t.after(() => api.emit('shutdown'));
  return { api, platform, site, fake, start, calls, logs, added, removed, C, S, status, get };
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 0.001, `${a} vs ${b}`);
const write = (c, value) => c.handleSetRequest(value, {});
const failedWith = status => error => error === status;

test('plugin alias and example configuration match the UI schema', () => {
  const file = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url)));
  const example = file('config.example.json');
  const schema = file('config.schema.json');
  assert.equal(example.platform, schema.pluginAlias);
  assert.equal(schema.pluginType, 'platform');
  for (const key of schema.schema.properties.sites.items.required) assert.ok(example.sites[0][key]);
});

test('launch discovers both temperatures, conditional sensors and diagnostics with a single POST', async t => {
  const { start, get, calls, added, C, S } = setup(t);
  await start();
  assert.equal(added.length, 2);
  near(await get(C.CurrentTemperature).handleGetRequest(), 21.4);
  near(await get(C.TargetTemperature).handleGetRequest(), 20);
  near(await get(C.TargetTemperature, office.serialNo).handleGetRequest(), 21.5);
  assert.equal(await get(C.CurrentHeatingCoolingState).handleGetRequest(), C.CurrentHeatingCoolingState.HEAT);
  assert.equal(await get(C.TargetHeatingCoolingState, office.serialNo).handleGetRequest(), C.TargetHeatingCoolingState.AUTO);
  assert.equal(get(C.CurrentRelativeHumidity).value, 40);
  assert.equal(get(C.CarbonDioxideLevel, lobby.serialNo, S.CarbonDioxideSensor).value, 900);
  assert.equal(get(C.CarbonDioxideDetected, lobby.serialNo, S.CarbonDioxideSensor).value, 1);
  assert.ok(!added[1].getService(S.CarbonDioxideSensor));
  assert.ok(!added[1].getService(S.Switch));
  assert.ok(!added[1].getService(S.Thermostat).testCharacteristic(C.CurrentRelativeHumidity));
  const run = added[0].getService(S.Thermostat).characteristics.find(c => c.displayName === 'Run Status');
  assert.equal(await run.handleGetRequest(), 'Heat-Stage1');
  assert.equal(calls.length, 1);
});

test('HomeKit writes target one device, combine mode and temperature, and confirm after 3 seconds', async t => {
  const { start, calls, get, C, S, fake } = setup(t);
  await start();
  await Promise.all([write(get(C.TargetTemperature), 24.5), write(get(C.TargetHeatingCoolingState), 2)]);
  assert.equal(calls[1].value, 'system:Cool;coolSetting:76;');
  assert.equal(calls[1].selection, 'serialNo:AAA-111;');
  near(await get(C.TargetTemperature).handleGetRequest(), 24.4);
  await Promise.all([write(get(C.Active, lobby.serialNo, S.Fanv2), 1), write(get(C.On, lobby.serialNo, S.Switch), false)]);
  assert.equal(calls[2].value, 'fan:On;frontKeypad:Off;');
  await Promise.all([write(get(C.HeatingThresholdTemperature, office.serialNo), 20.3),
    write(get(C.CoolingThresholdTemperature, office.serialNo), 25.6)]);
  assert.equal(calls[3].value, 'heatSetting:20;coolSetting:26;');
  assert.equal(calls[3].selection, 'serialNo:BBB-222;');
  await write(get(C.TargetHeatingCoolingState), 0);
  assert.equal(calls[4].value, 'system:Off;');
  fake.rows[0].temperature = '68';
  await new Promise(resolve => setTimeout(resolve, 3050));
  assert.equal(calls.length, 6);
  assert.equal(calls[5].request, 'get');
  near(await get(C.CurrentTemperature).handleGetRequest(), 20);
});

test('scheduled outliers remain visible, manual limits and inverted Auto ranges fail before sending', async t => {
  const { start, fake, get, C, calls, status } = setup(t);
  fake.rows[0].heatSetting = '50';
  await start();
  near(await get(C.HeatingThresholdTemperature).handleGetRequest(), 10);
  await assert.rejects(write(get(C.TargetTemperature), 23), failedWith(status.INVALID_VALUE_IN_REQUEST));
  assert.equal(calls.length, 1);
  assert.throws(() => changesFor(office, { heat: 22, cool: 21 }), InvalidSetting);
  assert.deepEqual(changesFor(office, { target: 22.5 }), { heatSetting: 20, coolSetting: 25 });
  assert.deepEqual(changesFor(lobby, { target: 21 }), { heatSetting: 70 });
  assert.deepEqual(changesFor(lobby, { fan: 0, keypad: true }), { fan: 'Auto', frontKeypad: 'On' });
});

test('a rejected write preserves state and a later command succeeds', async t => {
  const { start, get, fake, C, status } = setup(t);
  await start();
  fake.reject = true;
  await assert.rejects(write(get(C.TargetHeatingCoolingState), 2), failedWith(status.SERVICE_COMMUNICATION_FAILURE));
  assert.equal(await get(C.TargetHeatingCoolingState).handleGetRequest(), 1);
  fake.reject = false;
  await write(get(C.TargetHeatingCoolingState), 3);
  assert.equal(await get(C.TargetHeatingCoolingState).handleGetRequest(), 3);
});


test('lost site, missing devices and Unreachable never delete accessories or allow stale commands', async t => {
  const { start, fake, site, get, C, added, removed, status, S } = setup(t);
  await start();
  const offline = failedWith(status.SERVICE_COMMUNICATION_FAILURE);
  fake.fail = true;
  await site.refresh();
  await assert.rejects(get(C.CurrentTemperature).handleGetRequest(), offline);
  await assert.rejects(write(get(C.TargetHeatingCoolingState), 0), offline);
  fake.fail = false;
  fake.rows = [{ ...lobby, statusDisplay: 'Unreachable' }];
  await site.refresh();
  await assert.rejects(get(C.CurrentTemperature).handleGetRequest(), offline);
  await assert.rejects(get(C.CurrentTemperature, office.serialNo).handleGetRequest(), offline);
  fake.rows = [{ ...lobby, runStatus: 'Cool-Stage2' }, { ...office, runStatus: 'Fan2', co2Level: '710', humidity: '43' }];
  await site.refresh();
  assert.equal(await get(C.CurrentHeatingCoolingState).handleGetRequest(), 2);
  assert.equal(await get(C.CurrentFanState, office.serialNo, S.Fanv2).handleGetRequest(), 2);
  assert.equal(await get(C.CarbonDioxideLevel, office.serialNo, S.CarbonDioxideSensor).handleGetRequest(), 710);
  assert.equal(removed.length, 0);
  assert.equal(added.length, 2);
});

test('stale in-flight reads cannot undo a successful HomeKit write', async t => {
  const { start, site, fake, get, C } = setup(t);
  await start();
  const old = result(fake.rows);
  let release;
  fake.wait = new Promise(resolve => { release = resolve; });
  const inflight = site.refresh();
  await write(get(C.TargetHeatingCoolingState), 2);
  release(old);
  await inflight;
  assert.equal(await get(C.TargetHeatingCoolingState).handleGetRequest(), 2);
});

test('cached accessories preserve UUID and display preference without saving login details', async t => {
  const { api, start, get, C, added, calls, status } = setup(t);
  await start();
  await write(get(C.TemperatureDisplayUnits), 0);
  assert.equal(calls.length, 1);
  const encoded = JSON.stringify(api.platformAccessory.serialize(added[0]));
  for (const secret of [account.username, account.password]) assert.ok(!encoded.includes(secret));
  const cached = api.platformAccessory.deserialize(JSON.parse(encoded));
  api.emit('shutdown');
  const next = setup(t);
  next.platform.configureAccessory(cached);
  await assert.rejects(next.get(C.CurrentTemperature).handleGetRequest(), failedWith(status.SERVICE_COMMUNICATION_FAILURE));
  await next.start();
  assert.equal(next.added.length, 1);
  assert.equal(next.site.devices.get(lobby.serialNo).accessory.UUID, added[0].UUID);
  assert.equal(await next.get(C.TemperatureDisplayUnits).handleGetRequest(), 0);
  assert.equal(cached.services.length, added[0].services.length);
  await write(next.get(C.TargetTemperature), 21);
  assert.equal(next.calls[1].value, 'heatSetting:70;');
});

test('sites poll independently, applying per-site filters with distinct UUIDs for the same serial', async t => {
  const { start, added, calls, platform } = setup(t, { sites: [
    { ...account, serialNumbers: [lobby.serialNo] }, { ...account, site: 'second', pollInterval: 3600 },
  ] });
  await start();
  assert.equal(platform.sites.size, 2);
  assert.equal(new Set(calls.map(c => c.host)).size, 2);
  assert.equal(added.length, 3);
  assert.equal(new Set(added.map(a => a.UUID)).size, 3);
});

test('configuration errors do not erase the accessory cache', async t => {
  const { start, added } = setup(t);
  await start();
  const invalid = setup(t, { sites: [{ ...account, pollInterval: 2 }] });
  invalid.platform.configureAccessory(added[0]);
  await invalid.start();
  assert.equal(invalid.removed.length, 0);
  assert.equal(invalid.calls.length, 0);
  const filtered = setup(t, { sites: [{ ...account, serialNumbers: [office.serialNo] }] });
  filtered.platform.configureAccessory(added[0]);
  await filtered.start();
  assert.deepEqual(filtered.removed, [added[0]]);
});


test('a site that exceeds HomeKit capacity prompts for a filter instead of registering a partial list', async t => {
  const { start, fake, logs, added } = setup(t);
  fake.rows = Array.from({ length: 150 }, (_, i) => ({ ...lobby, serialNo: `AA-${i}` }));
  await start();
  assert.equal(added.length, 0);
  assert.ok(logs.some(line => line.includes('serialNumbers')));
});
