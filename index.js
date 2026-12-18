import { PelicanClient, PelicanError, validSerial } from './lib/client.js';
import { homeName, PelicanAccessory } from './lib/accessory.js';

const PLUGIN = 'homebridge-pelican';
const PLATFORM = 'PelicanWireless';
const MAX_BRIDGED_ACCESSORIES = 149;

export default function register(api) {
  api.registerPlatform(PLATFORM, PelicanPlatform);
}

class PelicanSite {
  devices = new Map();
  generation = 0;
  stopped = false;

  constructor(platform, log, config) {
    this.platform = platform;
    this.api = platform.api;
    this.log = log;
    this.client = new PelicanClient(config);
    this.id = this.api.hap.uuid.generate(`${PLUGIN}:${this.client.host}`);
    this.interval = config.pollInterval ?? 60;
    if (!Number.isInteger(this.interval) || this.interval < 30 || this.interval > 3600) {
      throw new PelicanError('Poll interval must be an integer between 30 and 3600 seconds.');
    }
    this.co2Threshold = config.co2Threshold ?? 1000;
    if (!Number.isInteger(this.co2Threshold) || this.co2Threshold < 1) {
      throw new PelicanError('The fallback CO2 threshold must be a positive integer.');
    }
    const list = config.serialNumbers ?? [];
    if (!Array.isArray(list) || !list.every(validSerial)) {
      throw new PelicanError('Serial numbers must be an array of letters, digits and hyphens.');
    }
    this.filter = new Set(list);
  }

  includes(serial) {
    return !this.filter.size || this.filter.has(serial);
  }

  attach(accessory) {
    const device = new PelicanAccessory(this, accessory);
    this.devices.set(accessory.context.serial, device);
    return device;
  }

  reconcile(rows) {
    const added = [];
    const updated = [];
    const matching = [...rows.keys()].filter(serial => this.includes(serial));
    const newCount = matching.filter(serial => !this.devices.has(serial)).length;
    const total = [...this.platform.sites.values()].reduce((count, site) => count + site.devices.size, 0);
    const tooMany = total + newCount > MAX_BRIDGED_ACCESSORIES;
    if (tooMany && !this.overLimit) {
      this.log.warn(`Adding ${newCount} thermostats from ${this.client.host} would exceed the HomeKit bridge limit. Select fewer serialNumbers. Keeping existing accessories only.`);
    }
    this.overLimit = tooMany;
    for (const serial of matching) {
      const row = rows.get(serial);
      let device = this.devices.get(serial);
      if (!device) {
        if (tooMany) continue;
        const uuid = this.api.hap.uuid.generate(`${this.id}:${serial}`);
        const accessory = new this.api.platformAccessory(homeName(row), uuid, this.api.hap.Categories.THERMOSTAT);
        accessory.context = { siteId: this.id, serial };
        device = this.attach(accessory);
        added.push(accessory);
        device.update(row);
      } else {
        const previous = device.bindings.size;
        device.update(row);
        if (device.bindings.size !== previous) updated.push(device.accessory);
      }
    }
    // Missing devices can indicate a temporary API or permissions issue.
    // Keep UUIDs, rooms and automations intact until explicitly filtered out.
    for (const [serial, device] of this.devices) {
      if (!rows.has(serial)) device.offline();
    }
    if (added.length) this.api.registerPlatformAccessories(PLUGIN, PLATFORM, added);
    if (updated.length) this.api.updatePlatformAccessories(updated);
    if (this.count !== matching.length) {
      this.log.info(`${matching.length} matching thermostat(s) on ${this.client.host}.`);
      this.count = matching.length;
    }
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => this.refresh(), ms);
  }

  confirm() {
    // A GET started before a successful write must never overwrite it.
    this.generation++;
    this.schedule(3000);
  }

  async refresh() {
    if (this.stopped) return;
    if (this.inFlight) {
      this.retry = true;
      return;
    }
    clearTimeout(this.timer);
    const generation = this.generation;
    this.inFlight = true;
    try {
      const rows = await this.client.getThermostats();
      if (!this.stopped && generation === this.generation) this.reconcile(rows);
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      for (const device of this.devices.values()) device.offline();
      const reason = error instanceof PelicanError ? error.message : 'Could not sync thermostats.';
      this.log.warn(`${this.client.host} — ${reason} Retrying in ${this.interval}s.`);
    } finally {
      this.inFlight = false;
      if (this.retry) {
        this.retry = false;
        this.schedule(0);
      } else if (generation === this.generation) {
        this.schedule(this.interval * 1000);
      }
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.client.close();
  }
}

export class PelicanPlatform {
  sites = new Map();
  excluded = [];
  validConfig = true;

  constructor(log, config, api) {
    this.api = api;
    if (!Array.isArray(config?.sites) || !config.sites.length) {
      log.error('Add a site in the Pelican Wireless plugin settings.');
      this.validConfig = false;
    } else {
      config.sites.forEach((entry, index) => {
        try {
          const site = new PelicanSite(this, log, entry);
          if (this.sites.has(site.id)) throw new PelicanError('Site is already configured.');
          this.sites.set(site.id, site);
        } catch (error) {
          this.validConfig = false;
          const reason = error instanceof PelicanError ? error.message : 'Invalid settings.';
          log.error(`Pelican site ${index + 1} — ${reason}`);
        }
      });
    }
    api.on('didFinishLaunching', () => {
      if (this.validConfig && this.excluded.length) {
        api.unregisterPlatformAccessories(PLUGIN, PLATFORM, this.excluded);
      }
      for (const site of this.sites.values()) void site.refresh();
    });
    api.on('shutdown', () => {
      for (const site of this.sites.values()) site.stop();
    });
  }

  configureAccessory(accessory) {
    const { siteId, serial } = accessory.context;
    const site = this.sites.get(siteId);
    if (site?.includes(serial)) {
      site.attach(accessory);
    } else if (this.validConfig) {
      this.excluded.push(accessory);
    } else {
      // The cache can outlive a configuration typo. Don't let a cached
      // characteristic accept a write while nothing is connected to it.
      const { HapStatusError, HAPStatus, Perms, Service } = this.api.hap;
      const unavailable = () => { throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE); };
      for (const service of accessory.services) {
        if (service.UUID === Service.AccessoryInformation.UUID) continue;
        for (const char of service.characteristics) {
          char.onGet(unavailable);
          if (char.props.perms.includes(Perms.PAIRED_WRITE)) char.onSet(unavailable);
        }
      }
    }
  }
}
