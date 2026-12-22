import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { AppError } from '../src/errors/app-error.js';
import { runWithActor, systemActor } from '../src/modules/audit/actor.js';
import {
  listVehicleTypes,
  seedVehicleTypes,
  setVehicleTypeActive,
  setVehicleTypeMaxSeats,
} from '../src/modules/vehicles/vehicle-type.service.js';
import { VehicleTypeCode } from '../src/types/enums.js';

const USAGE = `Usage:
  vehicle-types show
  vehicle-types seed                                      create Car and Bike if they are missing (Bike starts off)
  vehicle-types enable  --type BIKE --legal-ref "order no." --reason "why"
  vehicle-types disable --type BIKE --reason "why"
  vehicle-types set-max-seats --type CAR --seats 6 --reason "why"
"enable" switches a type on for new registrations and approvals. A type that needs legal approval (Bike) needs
--legal-ref. Rides in a city are also limited by that city's configuration (npm run city-config).
Every change is recorded in the audit trail as system:cli.`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}

async function show(): Promise<void> {
  const types = await listVehicleTypes();
  if (types.length === 0) console.info('No vehicle types. Run "vehicle-types seed".');
  for (const type of types) {
    console.info(
      `${type.code.padEnd(5)} ${type.isActive ? 'on ' : 'off'}  max passenger seats ${String(type.maxPassengerSeats)}` +
        `${type.requiresLegalApproval ? `  legal approval: ${type.legalApprovalReference ?? 'required, not given'}` : ''}`,
    );
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [command] = args;
  if (!['show', 'seed', 'enable', 'disable', 'set-max-seats'].includes(command ?? '')) {
    console.error(USAGE);
    return 2;
  }
  const typeArg = option(args, 'type');
  const reason = option(args, 'reason') ?? '';
  if (['enable', 'disable', 'set-max-seats'].includes(command ?? '')) {
    if (!VehicleTypeCode.is(typeArg) || reason === '') {
      console.error('--type CAR|BIKE and --reason "why" are required\n\n' + USAGE);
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
    const code = typeArg as VehicleTypeCode;
    await runWithActor(systemActor('cli'), async () => {
      if (command === 'seed') {
        const result = await seedVehicleTypes();
        console.info(`Created:  ${result.created.join(', ') || 'nothing'}`);
        console.info(`Existing: ${result.existing.join(', ') || 'nothing'} (left unchanged)`);
      } else if (command === 'enable' || command === 'disable') {
        await setVehicleTypeActive({
          code,
          active: command === 'enable',
          reason,
          legalApprovalReference: option(args, 'legal-ref'),
        });
        console.info(`${code} is now ${command === 'enable' ? 'on' : 'off'}.`);
      } else if (command === 'set-max-seats') {
        const seats = Number(option(args, 'seats'));
        await setVehicleTypeMaxSeats({ code, seats, reason });
        console.info(`${code} now allows at most ${String(seats)} passenger seats.`);
      }
    });
    await show();
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof AppError || error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
