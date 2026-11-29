import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorConfig } from '../../config/config.types.js';
import type { DatabaseAdapter } from '../../db/adapter.interface.js';
import { getCliCommand, validateConnectorConfig } from '../cli.js';

const packageJsonPath = fileURLToPath(new URL('../../../package.json', import.meta.url));
const cliPath = fileURLToPath(new URL('../cli.ts', import.meta.url));
const tsxLoaderUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  createDatabaseAdapter: vi.fn(),
}));

vi.mock('../../config/config.loader.js', () => ({ loadConfig: mocks.loadConfig }));
vi.mock('../../db/adapter.factory.js', () => ({
  createDatabaseAdapter: mocks.createDatabaseAdapter,
}));

describe('connector setup CLI', () => {
  it('dispatches the setup subcommand to the wizard', () => {
    expect(getCliCommand(['setup'])).toBe('setup');
  });

  it('keeps a bare CLI invocation on the server path', () => {
    expect(getCliCommand([])).toBe('start');
  });

  it('dispatches the validate subcommand without starting the server', () => {
    expect(getCliCommand(['validate'])).toBe('validate');
  });

  it('passes the setup subcommand from the documented npm script', async () => {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
      scripts: Record<string, string>;
    };

    expect(packageJson.scripts['setup']).toBe('tsx src/setup/cli.ts setup');
    expect(packageJson.scripts['validate']).toBe('tsx src/setup/cli.ts validate');
  });
});

describe('connector executable entry point', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'connector-cli-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it.each(['direct file', 'npm bin symlink'])(
    'fails validation of a missing config when invoked through the %s',
    async (invocation) => {
      let executable = cliPath;
      if (invocation === 'npm bin symlink') {
        executable = join(workDir, 'connector');
        await symlink(cliPath, executable);
      }
      const configPath = join(workDir, 'missing.config.yml');

      const result = spawnSync(
        process.execPath,
        ['--import', tsxLoaderUrl, executable, 'validate'],
        {
          cwd: workDir,
          env: { ...process.env, CONFIG_PATH: configPath },
          encoding: 'utf8',
          timeout: 30_000,
        },
      );

      expect(result.stderr).toContain(`Configuration file "${configPath}" does not exist.`);
      expect(result.status).toBe(1);
    },
    35_000,
  );
});

describe('validate reporting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mocks.loadConfig.mockReset();
    mocks.createDatabaseAdapter.mockReset();
  });

  function mockConnector(
    distinctStatuses: unknown[],
    rows: Record<string, unknown>[] = [
      { id: '1', title: 'Test', price: 100, availability: 'for_sale' },
    ],
    extraFields: Record<string, string> = {},
    attributes?: Record<string, string>,
  ): DatabaseAdapter {
    const dbAdapter = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue({
        rows,
        total: 10_000,
      }),
      distinctValues: vi.fn().mockResolvedValue(distinctStatuses),
    } as unknown as DatabaseAdapter;
    mocks.createDatabaseAdapter.mockReturnValue(dbAdapter);
    mocks.loadConfig.mockReturnValue({
      resources: {
        inventory: {
          table: 'inventory',
          idColumn: 'id',
          fields: {
            title: 'title',
            price: 'price',
            currency: "'SAR'",
            status: 'availability',
            ...extraFields,
          },
          statusValues: { ACTIVE: ['for_sale'] },
          ...(attributes ? { attributes } : {}),
          unknownStatusPolicy: 'RESERVED',
        },
      },
    } as unknown as ConnectorConfig);
    return dbAdapter;
  }

  it('reports source status values the merchant has not mapped', async () => {
    const dbAdapter = mockConnector(['for_sale', 'under_offer']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateConnectorConfig(packageJsonPath);

    expect(result).toEqual({
      unknownStatusValues: ['under_offer'],
      unknownStatusPolicy: 'RESERVED',
      wireContractViolationIds: [],
      unservableImageIds: [],
      unservableListingUrlIds: [],
      unreadableUpdatedAtIds: [],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"under_offer"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('RESERVED'));
    expect(dbAdapter.disconnect).toHaveBeenCalled();
  }, 15_000);

  it('names an unmapped blank status instead of an empty catalog', async () => {
    mockConnector([null, '   '], [{ id: '1', title: 'Test', price: 100, availability: null }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateConnectorConfig(packageJsonPath);

    expect(result.unknownStatusValues).toEqual(['']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('blank'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('RESERVED'));
  });

  it('stays quiet when every source status value is mapped', async () => {
    mockConnector(['for_sale']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateConnectorConfig(packageJsonPath);

    expect(result.unknownStatusValues).toEqual([]);
    expect(result.wireContractViolationIds).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about sampled listings withheld for a broken wire contract', async () => {
    const dbAdapter = mockConnector(
      ['for_sale'],
      [
        { id: '1', title: 'Valid listing', price: 100, availability: 'for_sale' },
        { id: '42', title: 'Broken listing', price: null, availability: 'for_sale' },
      ],
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateConnectorConfig(packageJsonPath);

    expect(result).toEqual({
      unknownStatusValues: [],
      unknownStatusPolicy: 'RESERVED',
      wireContractViolationIds: ['42'],
      unservableImageIds: [],
      unservableListingUrlIds: [],
      unreadableUpdatedAtIds: [],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"42"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('withheld from customers'));
    expect(dbAdapter.disconnect).toHaveBeenCalled();
  }, 15_000);

  it('reports relative image paths as an advisory rather than failing validation', async () => {
    // Every sampled row carries a site-relative path — the WordPress shape.
    // Before #25790 the probe threw here, which is what 503'd the resource and
    // made `npm run setup` refuse to write the config.
    const dbAdapter = mockConnector(
      ['for_sale'],
      [
        {
          id: '1',
          title: 'Valid listing',
          price: 100,
          availability: 'for_sale',
          image_urls: '/wp-content/uploads/2026/03/car-123.jpg',
        },
        {
          id: '2',
          title: 'Another listing',
          price: 200,
          availability: 'for_sale',
          image_urls: 'car-456.jpg',
        },
      ],
      { images: 'image_urls' },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateConnectorConfig(packageJsonPath);

    expect(result).toEqual({
      unknownStatusValues: [],
      unknownStatusPolicy: 'RESERVED',
      wireContractViolationIds: [],
      unservableImageIds: ['1', '2'],
      unservableListingUrlIds: [],
      unreadableUpdatedAtIds: [],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('absolute http(s) URLs'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('withheld from customers'));
    expect(dbAdapter.disconnect).toHaveBeenCalled();
  }, 15_000);

  it('warns when a mapped relative permalink has no public origin', async () => {
    mockConnector(
      ['for_sale'],
      [
        {
          id: '1',
          title: 'Valid listing',
          price: 100,
          availability: 'for_sale',
          permalink: '/product/honda-civic/',
        },
      ],
      {},
      { url: 'permalink' },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(validateConnectorConfig(packageJsonPath)).resolves.toMatchObject({
      unservableListingUrlIds: ['1'],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('public site origin'));
  });
});
