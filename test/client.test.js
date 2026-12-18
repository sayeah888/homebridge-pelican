import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSite, parseResponse, PelicanClient, PelicanError } from '../lib/client.js';

const login = { site: 'my-site', username: 'a+b@example.org', password: 'p &?#:;+' };
const success = '<result><success>1</success></result>';

test('normalizes short names and restricts HTTPS destinations', () => {
  for (const site of [' My-site ', 'my-site.officeclimatecontrol.net', 'https://MY-SITE.officeclimatecontrol.net/index.cgi?x=y']) {
    assert.equal(normalizeSite(site), 'my-site.officeclimatecontrol.net');
  }
  for (const site of ['', '  ', 'foo.bar', 'localhost:81', 'http://example.com', 'https://username@site',
    'officeclimatecontrol.net.example.com', 'https://site.officeclimatecontrol.net.evil.org/']) {
    assert.throws(() => normalizeSite(site), PelicanError);
  }
});

test('parses repeated thermostats, escaped XML and empty tags, ignoring nested sensors and invalid IDs', () => {
  const data = parseResponse(`<?xml version="1.0"?><result>
    <Thermostat><name>A &amp; B</name><serialNo>111-A</serialNo><temperature>70.3</temperature>
    <slaves><slave><temperature>12</temperature><serialNo>SENSOR</serialNo></slave></slaves></Thermostat>
    <Thermostat><serialno>222-B</serialno><name><![CDATA[X < Y]]></name><humidity/></Thermostat>
    <Thermostat><name>missing serial</name></Thermostat>
    <success>1</success></result>`);
  assert.deepEqual([...data.values()], [
    { serialNo: '111-A', name: 'A & B', temperature: '70.3' },
    { serialNo: '222-B', name: 'X < Y', humidity: '' },
  ]);
});

test('distinguishes empty GET, failed SET, malformed XML, and login failure', () => {
  const empty = '<result><success>0</success><message>No thermostats found matching selection criteria.</message></result>';
  assert.equal(parseResponse(empty).size, 0);
  assert.throws(() => parseResponse(empty, 'set'), /declined/);
  assert.throws(() => parseResponse('<result><message>Invalid password</message><success>0</success></result>'), /rejected/);
  for (const input of ['<result>', '<html><success>1</success></html>', '<!DOCTYPE result>' + success]) {
    assert.throws(() => parseResponse(input), /Invalid XML/);
  }
});

test('sends all poll fields in one form and scopes a multi-field command to a serial', async () => {
  const calls = [];
  const client = new PelicanClient(login, async (url, options) => {
    assert.equal(url, 'https://my-site.officeclimatecontrol.net/api.cgi');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(Object.fromEntries(new URLSearchParams(options.body.toString())));
    return new Response(success);
  });
  await client.getThermostats();
  await client.setThermostat('001-AAA', { system: 'Cool', coolSetting: 74 });
  assert.equal(calls[0].selection, '');
  assert.equal(calls[0].request, 'get');
  assert.ok(calls[0].value.split(';').includes('temperatureFormat'));
  assert.deepEqual(calls[1], {
    username: login.username, password: login.password, request: 'set',
    object: 'Thermostat', selection: 'serialNo:001-AAA;', value: 'system:Cool;coolSetting:74;',
  });
  await client.setThermostat('001-AAA', {});
  for (const [serial, changes] of [['', { fan: 'On' }], ['A;B', { system: 'Cool' }],
    ['A1', { fan: 'Auto;system:Heat' }], ['A1', { name: 'test' }], ['A1', { heatSetting: 2.5 }]]) {
    await assert.rejects(client.setThermostat(serial, changes), PelicanError);
  }
  assert.equal(calls.length, 2);
});

test('network and response errors cannot echo credentials into logs', async () => {
  for (const fn of [
    async () => { throw new Error(login.password); },
    async () => new Response('ignored', { status: 401 }),
    async () => new Response('ignored', { status: 403 }),
    async () => new Response('ignored', { status: 503 }),
    async () => new Response(`<result><success>0</success><message>${login.username}</message></result>`),
  ]) {
    const client = new PelicanClient(login, fn);
    await assert.rejects(client.getThermostats(), error => error instanceof PelicanError &&
      !error.message.includes(login.username) && !error.message.includes(login.password));
    assert.ok(!JSON.stringify(client).includes(login.password));
  }
});
