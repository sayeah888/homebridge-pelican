// HAP carries degrees Celsius, even when the Home app displays Fahrenheit.
// Pelican setpoints and their limits are whole degrees in the device's unit.
export const MODES = ['Off', 'Heat', 'Cool', 'Auto'];
export class InvalidSetting extends Error {}

export function number(value) {
  if (typeof value === 'string' && !value.trim()) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}

export function isCelsius(row) {
  return /^c(?:elsius)?$/i.test(row.temperatureFormat);
}

function tenths(value) {
  return Math.round(value * 10) / 10;
}

export function celsius(row, value) {
  const n = number(value);
  if (n === undefined) return undefined;
  return tenths(isCelsius(row) ? n : (n - 32) * 5 / 9);
}

function native(row, value) {
  if (!Number.isFinite(value)) throw new InvalidSetting();
  return isCelsius(row) ? value : value * 9 / 5 + 32;
}

export function target(row) {
  const heat = number(row.heatSetting);
  const cool = number(row.coolSetting);
  if (row.system === 'Cool') return celsius(row, cool);
  if (row.system === 'Auto' && heat !== undefined && cool !== undefined) {
    return celsius(row, (heat + cool) / 2);
  }
  return celsius(row, heat ?? cool);
}

// A schedule can set values outside the manual adjustment limits. Include
// them in the display range so HAP does not clamp the reported temperature.
export function ranges(row) {
  const bounds = (mode, current, min, max) => {
    const low = celsius(row, row[`min${mode}Setting`]) ?? min;
    const high = celsius(row, row[`max${mode}Setting`]) ?? max;
    const actual = celsius(row, current);
    return {
      minValue: Math.min(low, actual ?? low, high),
      maxValue: Math.max(high, actual ?? high, low),
      minStep: 0.1,
    };
  };
  const heat = bounds('Heat', row.heatSetting, 0, 25);
  const cool = bounds('Cool', row.coolSetting, 10, 35);
  // HomeKit may send a mode change and its new target together. Allow
  // either range here and check the effective mode when making the request.
  const both = {
    minValue: Math.min(heat.minValue, cool.minValue),
    maxValue: Math.max(heat.maxValue, cool.maxValue),
    minStep: 0.1,
  };
  return { heat, cool, both };
}

export function changesFor(row, input) {
  const changes = {};
  let mode = row.system;
  if ('mode' in input) {
    mode = MODES[input.mode];
    if (!mode) throw new InvalidSetting();
    changes.system = mode;
  }
  if ('fan' in input) changes.fan = input.fan ? 'On' : 'Auto';
  if ('keypad' in input) changes.frontKeypad = input.keypad ? 'On' : 'Off';

  function setPoint(kind, value) {
    if (!/^(?:f(?:ahrenheit)?|c(?:elsius)?)$/i.test(row.temperatureFormat)) throw new InvalidSetting();
    const key = kind === 'Heat' ? 'heatSetting' : 'coolSetting';
    const rounded = Math.round(value);
    if (rounded === number(row[key])) return;
    const min = number(row[`min${kind}Setting`]) ?? -Infinity;
    const max = number(row[`max${kind}Setting`]) ?? Infinity;
    if (!Number.isSafeInteger(rounded) || rounded < min || rounded > max) throw new InvalidSetting();
    changes[key] = rounded;
  }

  if ('heat' in input) setPoint('Heat', native(row, input.heat));
  if ('cool' in input) setPoint('Cool', native(row, input.cool));
  if ('target' in input) {
    if (mode === 'Auto') {
      // Explicit thresholds take precedence over a redundant single target.
      if (!('heat' in input || 'cool' in input)) {
        const heat = number(row.heatSetting);
        const cool = number(row.coolSetting);
        const delta = Math.round(native(row, input.target) - (heat + cool) / 2);
        setPoint('Heat', heat + delta);
        setPoint('Cool', cool + delta);
      }
    } else if (mode === 'Cool') {
      setPoint('Cool', native(row, input.target));
    } else if (mode === 'Heat' || mode === 'Off') {
      setPoint('Heat', native(row, input.target));
    } else {
      throw new InvalidSetting();
    }
  }
  if (mode === 'Auto' && ('heatSetting' in changes || 'coolSetting' in changes || 'mode' in input)) {
    const low = changes.heatSetting ?? number(row.heatSetting);
    const high = changes.coolSetting ?? number(row.coolSetting);
    if (!(low < high)) throw new InvalidSetting();
  }
  return changes;
}
