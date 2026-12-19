import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { AppError } from '../src/errors/app-error.js';
import { runWithActor, systemActor } from '../src/modules/audit/actor.js';
import { getCityByCode } from '../src/modules/catalog/catalog.service.js';
import {
  getActiveCityConfig,
  publishCityConfig,
  type CityConfigDto,
} from '../src/modules/city-config/city-config.service.js';
import type { CityConfigPatch } from '../src/modules/city-config/city-config.validation.js';
import { formatInr, paise, rupeesToPaise } from '../src/utils/money.js';

const USAGE = `Usage:
  city-config show --city IN-GJ-SUR
  city-config set  --city IN-GJ-SUR --reason "why" [options]

Options for "set" (give at least one):
  --commission 6              platform commission in percent (at most two decimals)
  --min-fare 25               minimum fare per seat, in rupees (for example 25 or 25.50)
  --max-detour-km 5           largest detour a driver may allow, in km (up to three decimals)
  --clear-detour              unset the detour limit (no detour allowed until it is set again)
  --timezone Asia/Kolkata     IANA time zone
  --car on|off                vehicle availability (also --bike on|off)
  --car-price-band 6-12       fare band in rupees per km, min-max (also --bike-price-band)
  --clear-car-price-band      remove the fare band (also --clear-bike-price-band)
  --expected-version 3        refuse the change unless version 3 is still the live one

Every change publishes a new version and is recorded in the audit trail as system:cli.`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}
const has = (args: string[], name: string): boolean => args.includes(`--${name}`);

function onOff(value: string, name: string): boolean {
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new Error(`--${name} must be "on" or "off"`);
}

/** Kilometres with up to three decimals to whole metres, without floating point. */
function kmToMeters(value: string): number {
  const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) throw new Error('--max-detour-km must be a number with at most three decimals');
  return Number(match[1]) * 1000 + Number((match[2] ?? '').padEnd(3, '0') || '0');
}

function priceBand(value: string, name: string): { min: number; max: number } {
  const match = /^(\d+(?:\.\d{1,2})?)-(\d+(?:\.\d{1,2})?)$/.exec(value);
  if (!match) throw new Error(`--${name} must look like 6-12 (rupees per km)`);
  return { min: rupeesToPaise(match[1] as string), max: rupeesToPaise(match[2] as string) };
}

function buildPatch(args: string[]): CityConfigPatch {
  const patch: CityConfigPatch = {};
  const commission = option(args, 'commission');
  if (commission !== undefined) patch.commissionPercent = Number(commission);
  const minFare = option(args, 'min-fare');
  if (minFare !== undefined) patch.minFarePaise = rupeesToPaise(minFare);
  const detour = option(args, 'max-detour-km');
  if (detour !== undefined) patch.maxDetourMeters = kmToMeters(detour);
  if (has(args, 'clear-detour')) patch.maxDetourMeters = null;
  const timezone = option(args, 'timezone');
  if (timezone !== undefined) patch.timezone = timezone;

  const vehicles: NonNullable<CityConfigPatch['vehicles']> = {};
  for (const [flag, code] of [
    ['bike', 'BIKE'],
    ['car', 'CAR'],
  ] as const) {
    const vehicle: NonNullable<NonNullable<CityConfigPatch['vehicles']>['BIKE']> = {};
    const enabled = option(args, flag);
    if (enabled !== undefined) vehicle.enabled = onOff(enabled, flag);
    const band = option(args, `${flag}-price-band`);
    if (band !== undefined) {
      const { min, max } = priceBand(band, `${flag}-price-band`);
      vehicle.minPricePerKmPaise = min;
      vehicle.maxPricePerKmPaise = max;
    }
    if (has(args, `clear-${flag}-price-band`)) {
      vehicle.minPricePerKmPaise = null;
      vehicle.maxPricePerKmPaise = null;
    }
    if (Object.keys(vehicle).length > 0) vehicles[code] = vehicle;
  }
  if (Object.keys(vehicles).length > 0) patch.vehicles = vehicles;
  return patch;
}

function print(config: CityConfigDto): void {
  const band = (v: CityConfigDto['vehicles']['CAR']): string =>
    v.minPricePerKmPaise === null || v.maxPricePerKmPaise === null
      ? 'not set'
      : `${formatInr(paise(v.minPricePerKmPaise))} to ${formatInr(paise(v.maxPricePerKmPaise))} per km`;
  console.info(`City:         ${config.countryCode}-${config.stateCode}-${config.cityCode}`);
  console.info(
    `Version:      ${String(config.version)} (${config.status}), since ${config.effectiveFrom.toISOString()}`,
  );
  console.info(`Reason:       ${config.reason}`);
  console.info(`Currency:     ${config.currency}`);
  console.info(`Time zone:    ${config.timezone}`);
  console.info(
    `Commission:   ${String(config.commissionPercent)}% (${String(config.commissionBasisPoints)} basis points)`,
  );
  console.info(
    `Minimum fare: ${formatInr(paise(config.minFarePaise))} per seat (${String(config.minFarePaise)} paise)`,
  );
  console.info(
    `Max detour:   ${config.maxDetourMeters === null ? 'not set (no detour allowed)' : `${String(config.maxDetourMeters)} m`}`,
  );
  console.info(
    `Car:          ${config.vehicles.CAR.enabled ? 'enabled' : 'disabled'}, fare band ${band(config.vehicles.CAR)}`,
  );
  console.info(
    `Bike:         ${config.vehicles.BIKE.enabled ? 'enabled' : 'disabled'}, fare band ${band(config.vehicles.BIKE)}`,
  );
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [command] = args;
  if (command !== 'show' && command !== 'set') {
    console.error(USAGE);
    return 2;
  }
  const city = option(args, 'city');
  const [countryCode, stateCode, cityCode] = (city ?? '').split('-');
  if (!countryCode || !stateCode || !cityCode) {
    console.error('--city must look like IN-GJ-SUR\n\n' + USAGE);
    return 2;
  }

  let patch: CityConfigPatch = {};
  let reason = '';
  if (command === 'set') {
    patch = buildPatch(args);
    reason = option(args, 'reason') ?? '';
    if (Object.keys(patch).length === 0 || reason === '') {
      console.error('"set" needs at least one value to change and --reason "why"\n\n' + USAGE);
      return 2;
    }
  }

  loadDotEnv();
  await connectDatabase(getEnv());
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');
    if (!(await verifyIndexes(db)).ok) {
      console.error(
        `Database "${db.databaseName}" is missing indexes (run "npm run db:indexes" first).`,
      );
      return 1;
    }
    console.info(`Database: ${db.databaseName}`);

    const found = await getCityByCode(countryCode, stateCode, cityCode);
    if (command === 'show') {
      print(await getActiveCityConfig(found.id));
      return 0;
    }

    const expected = option(args, 'expected-version');
    const result = await runWithActor(systemActor('cli'), () =>
      publishCityConfig(found.id, {
        patch,
        reason,
        ...(expected === undefined ? {} : { expectedVersion: Number(expected) }),
      }),
    );
    console.info(
      result.changed
        ? `Published version ${String(result.config.version)}.`
        : 'No change: those values are already in force.',
    );
    print(result.config);
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      if (error instanceof AppError) {
        console.error(
          `${error.message}${error.errors.map((e) => `\n  - ${String(e['path'])}: ${String(e['message'])}`).join('')}`,
        );
      } else {
        console.error(error instanceof Error ? error.message : error);
      }
      process.exit(1);
    },
  );
}
