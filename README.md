# Pelican Wireless for Homebridge

Control Pelican Wireless thermostats from Apple Home. This dynamic Homebridge plugin talks directly to the Pelican cloud. It needs internet access and a Pelican Site Manager account for each site. It runs without Home Assistant or Python.

This is an independent port of [wesl-3sgf/ha-pelican](https://github.com/wesl-3sgf/ha-pelican/tree/2e37eafab946b1c18b1fbf8ffae4df69fe982e0e). It follows the same site-wide polling and serial-number control model. The [Pelican request format](https://www.pelicanwireless.com/help-center/request-responses/) allows form-encoded HTTPS POST, so the plugin keeps credentials out of request URLs. It reads XML and uses the [Thermostat attributes](https://www.pelicanwireless.com/help-center/thermostat-attributes/).

## Install

1. Use a Node.js release supported by both your Homebridge installation and this plugin. The plugin accepts Node.js 22.12+ in the 22.x line, 24.x and 26.x. It targets Homebridge 1.8.5 or later in the 1.x line and Homebridge 2.x.
2. Copy `homebridge-pelican-0.1.0.tgz` to the host or container running Homebridge. Use the same npm environment that Homebridge uses for plugins. For a standard global installation, run this from the directory containing the file.

```sh
npm install -g ./homebridge-pelican-0.1.0.tgz
```

3. Open the Homebridge UI, go to **Plugins**, find **Pelican** and open its settings. Add a site with its site name, account email and password. Start with one thermostat serial number. Save and restart Homebridge.
4. Check the Homebridge log for the matching device count. If the bridge is already paired, find the thermostat in Apple Home. Otherwise pair Homebridge or its child bridge using the QR code in the UI.
5. Compare the temperature and mode with Pelican. When ready, try one small setpoint change within the thermostat's limits. Confirm it in Pelican, then restore the prior setting.

The package bundles its runtime dependencies. Installation does not require a build step. If your installation uses a local plugin directory, run `npm install /absolute/path/to/homebridge-pelican-0.1.0.tgz` in that directory instead.

## Configure in JSON

Alternatively, add the object below to the existing `platforms` array in Homebridge's `config.json`. Use one `PelicanWireless` entry with a separate object in `sites` for each site. Replace all sample values, including the serial number. The same object is in [config.example.json](config.example.json).

```json
{
  "platform": "PelicanWireless",
  "name": "Pelican Wireless",
  "sites": [
    {
      "site": "your-site",
      "username": "homebridge@example.com",
      "password": "replace-with-a-unique-password",
      "pollInterval": 60,
      "serialNumbers": ["123-ABCD"]
    }
  ]
}
```

| Site setting | How to use it |
| --- | --- |
| `site` | Supply the short site name, its `.officeclimatecontrol.net` hostname or its HTTPS URL. The plugin only connects to Pelican site hosts over HTTPS. |
| `username`, `password` | Use a dedicated account with access to the selected thermostats. Homebridge stores these values in its configuration. Protect the config and any backups. |
| `serialNumbers` | Use exact serial numbers, including hyphens. An empty array or omitted field includes every accessible thermostat at this site. Filtering is local. |
| `pollInterval` | Optional number of seconds between polls, from 30 through 3600. Defaults to 60. |
| `co2Threshold` | Optional fallback for the HomeKit CO₂ indicator in ppm. Defaults to 1000. Pelican's positive `co2Setting` takes precedence. This option never changes ventilation settings. |

Each thermostat uses one accessory slot. The [HomeKit bridge limit](https://github.com/homebridge/homebridge/wiki/HomeKit-Glossary-of-Terms) is 149 bridged accessories. If a site's new devices would take this plugin above 149, it keeps existing accessories and logs a warning. Leave room for other plugins on a shared bridge. For a large installation, split the serial numbers across independent bridges.

## Controls and readings

| Apple Home control | Pelican behavior |
| --- | --- |
| Off, Heat, Cool, Auto | Changes `system`. Heating and cooling activity come from `runStatus`. Idle and fan-only operation show no active heating or cooling. |
| Target temperature | Heat and Cool adjust the respective setpoint. An explicit single target while Off updates the stored heat setpoint and leaves the system off. |
| Auto range | Lower and upper thresholds control heating and cooling. A client sending only the midpoint shifts both setpoints together, preserving their separation. |
| Display units | Defaults to the thermostat's units. Changing this preference in HomeKit leaves the physical thermostat's configuration intact. |
| Fan | On requests continuous fan operation. Off returns it to Auto, which still allows the thermostat to run the fan. |
| Keypad | On enables the physical buttons. Off locks them. |
| Temperature and humidity | The thermostat service reports room temperature and adds relative humidity when available. |
| CO₂ | A sensor reports ppm. Its HomeKit indicator switches on at the configured threshold. This is a ventilation indicator. |

The plugin adds optional controls and sensors when the device reports them. A zero humidity or CO₂ reading is treated as unavailable. HomeKit clients that support custom characteristics can also read run status, display status, occupancy mode, change source, schedule, auxiliary heat and group. Apple Home may hide these fields. Pelican occupancy is a thermostat setting and is not presented as a presence detector.

HomeKit communicates in Celsius. Pelican setpoints round to whole degrees in the thermostat's native unit. Scheduled values can fall outside the manual limits and still display correctly. The plugin rejects changes outside the device's reported limits and inverted Auto ranges. Pelican can enforce additional restrictions. Schedules remain active and may replace manual setpoints.

## Synchronization and troubleshooting

- Each site gets one request per poll. HomeKit reads use cached data. The plugin combines simultaneous changes to a thermostat in one request, updates the display on success and checks the site again about three seconds later.
- If discovery finds zero devices, check the site, account access and exact serial numbers. The plugin reports login and connectivity failures without logging raw responses or credentials.
- Failed polls, missing devices and Pelican's `Unreachable` status cause affected accessories to return a communication error. The next successful poll restores service. A temporary outage leaves accessory IDs and room assignments intact.
- Removing a site or excluding a serial number in a valid configuration unregisters those cached accessories at restart. Check automations before reducing the list.
- Schedule editing, events, history, power modules and separate remote sensors are outside the scope of this port.

## Development and verification

From the source directory, install the locked dependencies, run the tests and build an installable archive.

```sh
npm ci --ignore-scripts
npm test
npm pack
```

The tests use real Homebridge accessory classes with simulated Pelican responses. Version 0.1.0 passed the suite on Homebridge 1.11.4 and 2.5.1 under Node.js 24. Read-only checks against Pelican's public demo covered site discovery, serial selection and HomeKit value conversion. Writes were tested only with a simulator. Physical thermostats and Apple Home pairing still need field verification.

## License

[MIT](LICENSE). The original ha-pelican copyright notice is retained. This community project is independent of Pelican Wireless Systems.
