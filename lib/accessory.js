import { setTimeout as delay } from 'node:timers/promises';
import { PelicanError } from './client.js';
import { celsius, changesFor, InvalidSetting, isCelsius, MODES, number, ranges, target } from './temperature.js';

export function homeName(row) {
  const name = (row.name || '').normalize('NFC').replace(/[^\p{L}\p{N}' -]/gu, ' ')
    .replace(/\s+/g, ' ').replace(/^[ '-]+|[ '-]+$/g, '');
  return name || row.serialNo;
}

const DIAGNOSTICS = {
  runStatus: 'Run Status', statusDisplay: 'Status Display', status: 'Occupancy',
  setBy: 'Set By', schedule: 'Schedule', auxStatus: 'Auxiliary Heat', groupName: 'Group',
};

const hasHumidity = row => number(row.humidity) > 0 && number(row.humidity) <= 100;
const hasCO2 = row => number(row.co2Level) > 0;
const hasFan = row => ['On', 'Auto'].includes(row.fan);
const hasKeypad = row => ['On', 'Off'].includes(row.frontKeypad);

export class PelicanAccessory {
  bindings = new Map();
  tail = Promise.resolve();
  online = false;
  row = {};

  constructor(site, accessory) {
    this.site = site;
    this.accessory = accessory;
    this.hap = site.api.hap;
    const { Service: S, Characteristic: C } = this.hap;
    const t = this.thermostat = this.service(S.Thermostat);
    t.setPrimaryService(true);
    const current = C.CurrentHeatingCoolingState;
    this.bind(t, C.CurrentHeatingCoolingState, r => {
      if (/^Heat/i.test(r.runStatus)) return current.HEAT;
      if (/^Cool/i.test(r.runStatus)) return current.COOL;
      return r.runStatus ? current.OFF : undefined;
    });
    this.bind(t, C.TargetHeatingCoolingState, r =>
      MODES.includes(r.system) ? MODES.indexOf(r.system) : undefined, 'mode');
    this.bind(t, C.CurrentTemperature, r => celsius(r, r.temperature));
    this.bind(t, C.TargetTemperature, target, 'target');
    this.bind(t, C.HeatingThresholdTemperature, r => celsius(r, r.heatSetting), 'heat');
    this.bind(t, C.CoolingThresholdTemperature, r => celsius(r, r.coolSetting), 'cool');
    const units = C.TemperatureDisplayUnits;
    this.bind(t, units, r => accessory.context.units ?? (isCelsius(r) ? units.CELSIUS : units.FAHRENHEIT))
      .onSet(value => {
        // Changing a HomeKit display preference must not rescale the physical thermostat.
        accessory.context.units = value;
        site.api.updatePlatformAccessories([accessory]);
      });

    for (const [key, label] of Object.entries(DIAGNOSTICS)) {
      const uuid = this.hap.uuid.generate(`homebridge-pelican:${key}`);
      const char = t.characteristics.find(c => c.UUID === uuid) ??
        t.addCharacteristic(new C(label, uuid, {
          format: this.hap.Formats.STRING, perms: [this.hap.Perms.PAIRED_READ, this.hap.Perms.NOTIFY],
        }));
      this.bind(t, char, r => (r[key] || '').slice(0, 64));
    }
    this.configureOptions();
  }

  service(Service, suffix) {
    return this.accessory.getService(Service) ?? this.accessory.addService(
      Service, suffix ? `${this.accessory.displayName} ${suffix}` : this.accessory.displayName);
  }

  failure(status = this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE) {
    return new this.hap.HapStatusError(status);
  }

  bind(service, Type, read, field) {
    const char = typeof Type === 'function' ? service.getCharacteristic(Type) : Type;
    this.bindings.set(char, read);
    char.onGet(() => {
      const value = read(this.row);
      if (!this.online || value == null) throw this.failure();
      return value;
    });
    if (field) char.onSet(value => this.write(field, value));
    return char;
  }

  configureOptions() {
    const { Service: S, Characteristic: C } = this.hap;
    const row = this.row;
    const cached = Type => this.accessory.getService(Type);
    if (!this.humidity && (hasHumidity(row) || this.thermostat.testCharacteristic(C.CurrentRelativeHumidity))) {
      this.humidity = this.bind(this.thermostat, C.CurrentRelativeHumidity,
        r => hasHumidity(r) ? number(r.humidity) : undefined);
    }
    if (!this.co2 && (hasCO2(row) || cached(S.CarbonDioxideSensor))) {
      this.co2 = this.service(S.CarbonDioxideSensor, 'CO2');
      this.bind(this.co2, C.CarbonDioxideLevel, r => hasCO2(r) ? number(r.co2Level) : undefined);
      this.bind(this.co2, C.CarbonDioxideDetected, r => {
        if (!hasCO2(r)) return undefined;
        const limit = number(r.co2Setting);
        return Number(number(r.co2Level) >= (limit > 0 ? limit : this.site.co2Threshold));
      });
    }
    if (!this.keypad && (hasKeypad(row) || cached(S.Switch))) {
      this.keypad = this.service(S.Switch, 'Keypad');
      this.bind(this.keypad, C.On, r => hasKeypad(r) ? r.frontKeypad === 'On' : undefined, 'keypad');
    }
    if (!this.fan && (hasFan(row) || cached(S.Fanv2))) {
      this.fan = this.service(S.Fanv2, 'Fan');
      this.bind(this.fan, C.Active, r => hasFan(r) ? Number(r.fan === 'On') : undefined, 'fan');
      this.bind(this.fan, C.CurrentFanState, r => {
        if (!hasFan(r)) return undefined;
        if (/^Fan/i.test(r.runStatus)) return C.CurrentFanState.BLOWING_AIR;
        return r.fan === 'On' ? C.CurrentFanState.IDLE : C.CurrentFanState.INACTIVE;
      });
    }
  }

  offline() {
    this.online = false;
    for (const char of this.bindings.keys()) char.updateValue(this.failure());
  }

  update(row) {
    this.row = row;
    const { Service: S, Characteristic: C } = this.hap;
    const info = this.accessory.getService(S.AccessoryInformation);
    info.updateCharacteristic(C.Manufacturer, 'Pelican Wireless Systems')
      .updateCharacteristic(C.SerialNumber, row.serialNo)
      .updateCharacteristic(C.Model, row.modelNo || 'Thermostat');
    if (row.version) info.updateCharacteristic(C.FirmwareRevision, row.version);
    this.configureOptions();
    if (/^unreachable$/i.test(row.statusDisplay)) return this.offline();
    this.online = true;
    const { heat, cool, both } = ranges(row);
    const t = this.thermostat;
    for (const [type, props] of [
      [C.HeatingThresholdTemperature, heat], [C.CoolingThresholdTemperature, cool], [C.TargetTemperature, both],
    ]) {
      const char = t.getCharacteristic(type);
      if (char.props.minValue === props.minValue && char.props.maxValue === props.maxValue) continue;
      // HAP revalidates the old (initially placeholder) value in setProps.
      // Invalidate it before narrowing the range, then publish the real reading below.
      if (char.value < props.minValue || char.value > props.maxValue) char.updateValue(this.failure());
      char.setProps(props);
    }
    for (const [char, read] of this.bindings) char.updateValue(read(row) ?? this.failure());
  }

  // HomeKit can write mode and temperature (or both Auto thresholds) in
  // either order. Merge a short burst into one serial-scoped transaction.
  write(field, value) {
    if (!this.online || this.site.stopped) throw this.failure();
    if (!this.pending) {
      const fields = {};
      const done = this.tail.then(async () => {
        await delay(75);
        this.pending = undefined;
        await this.commit(fields);
      });
      this.pending = { fields, done };
      this.tail = done.catch(() => {});
    }
    this.pending.fields[field] = value;
    return this.pending.done;
  }

  async commit(fields) {
    if (!this.online || this.site.stopped) throw this.failure();
    try {
      const changes = changesFor(this.row, fields);
      if (!Object.keys(changes).length) return;
      await this.site.client.setThermostat(this.row.serialNo, changes);
      if (this.site.stopped) return;
      this.site.confirm();
      if (this.online) this.update({ ...this.row, ...changes });
    } catch (error) {
      if (error instanceof InvalidSetting) throw this.failure(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      if (!this.site.stopped) {
        this.site.log.warn(error instanceof PelicanError ? error.message : 'Thermostat update failed.');
        this.site.confirm();
      }
      throw this.failure();
    }
  }
}
