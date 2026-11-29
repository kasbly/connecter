#!/usr/bin/env node

import 'dotenv/config';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';
import type { UnknownStatusPolicy } from '../config/config.types.js';

export function getCliCommand(args: readonly string[]): 'setup' | 'validate' | 'start' {
  if (args[0] === 'setup') return 'setup';
  if (args[0] === 'validate') return 'validate';
  return 'start';
}

export interface ConnectorValidationResult {
  /** Source status values the probe saw that no `statusValues` entry maps. */
  unknownStatusValues: string[];
  /** Status every listing carrying one of those values is reported as. */
  unknownStatusPolicy: UnknownStatusPolicy;
  /** Sampled listing ids withheld because they fail the JSON wire contract. */
  wireContractViolationIds: string[];
  /** Sampled listing ids served without an image value that is not a URL. */
  unservableImageIds: string[];
  /** Sampled listing ids whose mapped customer URL needs a public origin. */
  unservableListingUrlIds: string[];
  /** Sampled listing ids served with `updatedAt: null` for an unreadable text date. */
  unreadableUpdatedAtIds: string[];
}

/**
 * Runs the same probe `/health` runs, and reports what it found. Discarding the
 * probe's result here is how a merchant could add a source status value — or
 * leave a NULL price in a sampled row — and be told "probe passed" while those
 * listings silently stopped being sellable (#23293, #25309).
 */
export async function validateConnectorConfig(
  configPath: string,
): Promise<ConnectorValidationResult> {
  const { loadConfig } = await import('../config/config.loader.js');
  const { createDatabaseAdapter } = await import('../db/adapter.factory.js');
  const {
    formatUnknownStatusWarning,
    formatUnservableImageWarning,
    formatUnsearchableRelationWarning,
    formatUnservableListingUrlWarning,
    formatUnreadableUpdatedAtWarning,
    formatWireContractViolationWarning,
    probeInventoryResource,
  } = await import('../routes/health.route.js');
  try {
    await access(configPath);
  } catch {
    throw new Error(`Configuration file "${configPath}" does not exist.`);
  }

  const config = loadConfig(configPath);
  const inventoryResource = config.resources.inventory;
  const dbAdapter = createDatabaseAdapter(config.database);
  let unknownStatusValues: string[];
  let wireContractViolationIds: string[];
  let unservableImageIds: string[];
  let unservableListingUrlIds: string[];
  let unreadableUpdatedAtIds: string[];
  let unsearchableRelations: string[];
  try {
    await dbAdapter.connect();
    ({
      unknownStatusValues,
      wireContractViolationIds,
      unservableImageIds,
      unservableListingUrlIds,
      unreadableUpdatedAtIds,
      unsearchableRelations,
    } = await probeInventoryResource(dbAdapter, inventoryResource));
  } finally {
    await dbAdapter.disconnect();
  }

  const unknownStatusPolicy = inventoryResource.unknownStatusPolicy ?? 'DRAFT';
  const warning = formatUnknownStatusWarning(unknownStatusValues, unknownStatusPolicy);
  if (warning) console.warn(`Warning: ${warning}`);
  const wireContractWarning = formatWireContractViolationWarning(wireContractViolationIds);
  if (wireContractWarning) console.warn(`Warning: ${wireContractWarning}`);
  const unservableImageWarning = formatUnservableImageWarning(unservableImageIds);
  if (unservableImageWarning) console.warn(`Warning: ${unservableImageWarning}`);
  const unservableListingUrlWarning = formatUnservableListingUrlWarning(unservableListingUrlIds);
  if (unservableListingUrlWarning) console.warn(`Warning: ${unservableListingUrlWarning}`);
  const unreadableUpdatedAtWarning = formatUnreadableUpdatedAtWarning(unreadableUpdatedAtIds);
  if (unreadableUpdatedAtWarning) console.warn(`Warning: ${unreadableUpdatedAtWarning}`);
  const unsearchableRelationWarning = formatUnsearchableRelationWarning(unsearchableRelations);
  if (unsearchableRelationWarning) console.warn(`Warning: ${unsearchableRelationWarning}`);

  return {
    unknownStatusValues,
    unknownStatusPolicy,
    wireContractViolationIds,
    unservableImageIds,
    unservableListingUrlIds,
    unreadableUpdatedAtIds,
  };
}

async function run(): Promise<void> {
  const command = getCliCommand(process.argv.slice(2));
  if (command === 'setup') {
    const { runWizard } = await import('./wizard.js');
    try {
      await runWizard();
    } catch (error) {
      if (error instanceof Error && error.message.includes('User force closed')) {
        console.log('\nSetup cancelled.');
        process.exit(0);
      }
      console.error('\nSetup failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  } else if (command === 'validate') {
    try {
      const configPath = process.env['CONFIG_PATH'] ?? resolve('connector.config.yml');
      console.log(`Validating ${configPath}...`);
      await validateConnectorConfig(configPath);
      console.log('Configuration and inventory resource probe passed.');
    } catch (error) {
      console.error('\nValidation failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  } else {
    // Default: start the server
    const { startConnector } = await import('../index.js');
    await startConnector();
  }
}

/**
 * npm links the `connector` bin as a symlink. Node loads the link's target while
 * `process.argv[1]` keeps the link path, so compare real paths: comparing the two
 * as written made `connector validate` exit 0 without running (#40219).
 */
function isEntryPoint(): boolean {
  const invokedFile = process.argv[1];
  if (!invokedFile) return false;
  try {
    return realpathSync(invokedFile) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // `argv[1]` need not name a file when something else imports this module.
    return false;
  }
}

if (isEntryPoint()) {
  await run();
}
