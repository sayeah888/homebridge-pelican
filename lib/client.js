import { SaxesParser } from 'saxes';

const FIELDS = [
  'name', 'groupName', 'serialNo', 'modelNo', 'version', 'system', 'heatSetting',
  'coolSetting', 'fan', 'status', 'temperature', 'humidity', 'co2Level', 'co2Setting',
  'setBy', 'frontKeypad', 'runStatus', 'statusDisplay', 'auxStatus', 'temperatureFormat',
  'minHeatSetting', 'maxHeatSetting', 'minCoolSetting', 'maxCoolSetting', 'schedule',
];
const FIELD = new Map(FIELDS.map(key => [key.toLowerCase(), key]));
const AUTH_ERROR = 'Pelican rejected the login. Check the site, email and password.';

export class PelicanError extends Error {}

export function normalizeSite(value) {
  const site = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const match = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.officeclimatecontrol\.net)?(?:[/?#].*)?$/.exec(site);
  if (!match) throw new PelicanError('Enter a Pelican site name or its officeclimatecontrol.net HTTPS URL.');
  return `${match[1]}.officeclimatecontrol.net`;
}

export function validSerial(value) {
  return typeof value === 'string' && /^[A-Za-z0-9-]+$/.test(value);
}

// Read only direct scalar children of each Thermostat. A remote sensor can
// have its own name, serial number and temperature nested under "slaves".
export function parseResponse(xml, request = 'get') {
  const devices = new Map();
  let row, success, message, text;
  const path = [];
  try {
    const parser = new SaxesParser();
    parser.on('doctype', () => { throw new Error(); });
    parser.on('opentag', tag => {
      const name = tag.name.toLowerCase();
      path.push(name);
      if (path.length === 1 && name !== 'result') throw new Error();
      if (path.length === 2 && name === 'thermostat') row = {};
      text = '';
    });
    parser.on('text', chunk => { text += chunk; });
    parser.on('cdata', chunk => { text += chunk; });
    parser.on('closetag', () => {
      const name = path.pop();
      const value = text.trim();
      if (path.length === 2 && row && FIELD.has(name)) {
        row[FIELD.get(name)] = value;
      } else if (path.length === 1) {
        if (name === 'success') success = value;
        if (name === 'message') message = value;
        if (name === 'thermostat') {
          if (validSerial(row.serialNo)) devices.set(row.serialNo, row);
          row = undefined;
        }
      }
      text = '';
    });
    parser.write(xml.trim()).close();
  } catch {
    throw new PelicanError('Invalid XML from Pelican.');
  }

  if (success !== '1') {
    if (/password|username|login|authenticat|unauthorized|invalid user/i.test(message)) {
      throw new PelicanError(AUTH_ERROR);
    }
    if (request === 'get' && /no thermostats found/i.test(message)) return new Map();
    // Responses can contain sensitive input. Never propagate the raw error.
    throw new PelicanError(`Pelican declined the ${request} request. Check permissions and device limits.`);
  }
  return devices;
}

const WRITABLE = {
  system: ['Off', 'Heat', 'Cool', 'Auto'],
  fan: ['Auto', 'On'],
  frontKeypad: ['On', 'Off'],
  heatSetting: null,
  coolSetting: null,
};

export class PelicanClient {
  #username;
  #password;
  #fetch;
  #stop = new AbortController();

  constructor({ site, username, password }, fetchImpl = globalThis.fetch) {
    this.host = normalizeSite(site);
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
      throw new PelicanError('A Pelican email and password are required.');
    }
    this.#username = username.trim();
    this.#password = password;
    this.#fetch = fetchImpl;
  }

  close() { this.#stop.abort(); }

  getThermostats() {
    return this.#request('get', '', FIELDS.join(';'));
  }

  async setThermostat(serial, changes) {
    if (!validSerial(serial)) throw new PelicanError('Invalid thermostat serial number.');
    let value = '';
    for (const [key, item] of Object.entries(changes)) {
      if (!Object.hasOwn(WRITABLE, key) ||
          !(WRITABLE[key] ? WRITABLE[key].includes(item) : Number.isSafeInteger(item))) {
        throw new PelicanError('Invalid thermostat command.');
      }
      value += `${key}:${item};`;
    }
    if (value) await this.#request('set', `serialNo:${serial};`, value);
  }

  async #request(request, selection, value) {
    const body = new URLSearchParams({
      username: this.#username, password: this.#password, request,
      object: 'Thermostat', selection, value,
    });
    // Bound writes to fit within HomeKit's response window. Never replay a
    // timed-out command or forward the form (including credentials) on redirect.
    const timeout = AbortSignal.timeout(request === 'set' ? 6500 : 25000);
    const signal = AbortSignal.any([timeout, this.#stop.signal]);
    try {
      const response = await this.#fetch(`https://${this.host}/api.cgi`, {
        method: 'POST', body, redirect: 'error', signal,
      });
      if ([401, 403].includes(response.status)) throw new PelicanError(AUTH_ERROR);
      if (!response.ok) throw new PelicanError(`Pelican returned HTTP ${response.status}.`);
      return parseResponse(await response.text(), request);
    } catch (error) {
      if (error instanceof PelicanError) throw error;
      throw new PelicanError(timeout.aborted ? 'Pelican timed out.' : 'Could not reach Pelican over HTTPS.');
    }
  }
}
