import { Test } from '@nestjs/testing';
import { providers } from 'ethers';
import { MockProviderModule } from 'provider';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import { ConfigModule } from 'common/config';
import { LoggerModule } from 'common/logger';
import { PrometheusModule } from 'common/prometheus';
import { RepositoryModule, RepositoryService } from 'contracts/repository';
import { SigningKeysStoreService } from './store';
import { DB_DIR, DB_LAYER_DIR } from './store/store.constants';
import { SIGNING_KEYS_REGISTRY_FINALIZED_TAG } from './signing-keys-registry.constants';
import { mockRepository } from 'contracts/repository/repository.mock';
import { LocatorService } from 'contracts/repository/locator/locator.service';
import { mockLocator } from 'contracts/repository/locator/locator.mock';
import { cacheMock, newEvent } from './store/store.fixtures';
import { SigningKeysRegistryModule } from './signing-keys-registry.module';
import { SigningKeysRegistryService } from './signing-keys-registry.service';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { SigningKeysRegistryFetcherService } from './fetcher';

describe('SigningKeysRegistryService', () => {
  const { signal } = new AbortController();
  let dbService: SigningKeysStoreService;
  let repositoryService: RepositoryService;
  let locatorService: LocatorService;
  let signingKeysRegistryService: SigningKeysRegistryService;
  let signingKeysFetch: SigningKeysRegistryFetcherService;
  let provider: SimpleFallbackJsonRpcBatchProvider;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        PrometheusModule,
        ConfigModule.forRoot(),
        MockProviderModule.forRoot(),
        RepositoryModule,
        LoggerModule,
        SigningKeysRegistryModule,
      ],
    })
      .overrideProvider(SIGNING_KEYS_REGISTRY_FINALIZED_TAG)
      .useValue('latest')
      .overrideProvider(DB_DIR)
      .useValue('leveldb-spec')
      .overrideProvider(DB_LAYER_DIR)
      .useValue('signing-keys-spec')
      .compile();

    dbService = moduleRef.get(SigningKeysStoreService);
    repositoryService = moduleRef.get(RepositoryService);
    locatorService = moduleRef.get(LocatorService);
    signingKeysRegistryService = moduleRef.get(SigningKeysRegistryService);
    signingKeysFetch = moduleRef.get(SigningKeysRegistryFetcherService);
    provider = moduleRef.get(SimpleFallbackJsonRpcBatchProvider);

    const loggerService = moduleRef.get(WINSTON_MODULE_NEST_PROVIDER);
    jest.spyOn(loggerService, 'warn').mockImplementation(() => undefined);
    jest.spyOn(loggerService, 'log').mockImplementation(() => undefined);

    mockLocator(locatorService);
    await mockRepository(repositoryService);
    await dbService.initialize();
  });

  afterEach(async () => {
    try {
      await dbService.deleteCache(signal);
      await dbService.close();
    } catch (error) {}
  });

  it('should clear cache and update if new module was added', async () => {
    await dbService.insertEventsCacheBatch(cacheMock, signal);
    const result = await dbService.getEventsCache();
    const expected = cacheMock;

    expect(result.headers).toEqual(cacheMock.headers);
    expect(result.data.length).toEqual(expected.data.length);
    expect(result.data).toEqual(expect.arrayContaining(expected.data));

    const endBlock = newEvent.blockNumber + 2000; // (10 - (newEvent.blockNumber % 10));

    jest
      .spyOn(signingKeysFetch, 'fetchEventsFallOver')
      .mockImplementation(async () => {
        return {
          events: [...cacheMock.data, newEvent],
          stakingModulesAddresses: [
            ...cacheMock.headers.stakingModulesAddresses,
            newEvent.moduleAddress,
          ],
          startBlock: expected.headers.startBlock,
          endBlock,
        };
      });

    jest.spyOn(provider, 'getBlock').mockImplementation(async () => {
      return { number: endBlock } as providers.Block;
    });

    jest
      .spyOn(signingKeysRegistryService, 'getDeploymentBlockByNetwork')
      .mockImplementation(async () => {
        return expected.headers.startBlock;
      });

    const deleteCache = jest.spyOn(dbService, 'deleteCache');

    await signingKeysRegistryService.handleNewBlock(
      [...cacheMock.headers.stakingModulesAddresses, newEvent.moduleAddress],
      signal,
    );

    expect(deleteCache).toHaveBeenCalledTimes(1);

    const newResult = await dbService.getEventsCache();

    expect(newResult.headers.stakingModulesAddresses).toEqual([
      ...cacheMock.headers.stakingModulesAddresses,
      newEvent.moduleAddress,
    ]);
    expect(newResult.headers.startBlock).toEqual(result.headers.startBlock);
    expect(newResult.headers.endBlock).toEqual(endBlock);
    expect(newResult.data.length).toEqual([...cacheMock.data, newEvent].length);
    expect(newResult.data).toEqual(
      expect.arrayContaining([...cacheMock.data, newEvent]),
    );
  });

  it('should reject the write of an update that was aborted during an events request', async () => {
    const modules = cacheMock.headers.stakingModulesAddresses;
    await dbService.insertEventsCacheBatch(cacheMock, signal);

    const firstFinalizedBlock = cacheMock.headers.endBlock + 100;
    const secondFinalizedBlock = cacheMock.headers.endBlock + 200;

    jest
      .spyOn(signingKeysRegistryService, 'getDeploymentBlockByNetwork')
      .mockResolvedValue(cacheMock.headers.startBlock);
    jest
      .spyOn(provider, 'getBlock')
      .mockResolvedValueOnce({ number: firstFinalizedBlock } as providers.Block)
      .mockResolvedValueOnce({
        number: secondFinalizedBlock,
      } as providers.Block);

    let requestStarted!: () => void;
    const firstRequestStarted = new Promise<void>(
      (resolve) => (requestStarted = resolve),
    );
    let finishFirstRequest!: () => void;
    const firstRequest = new Promise<void>(
      (resolve) => (finishFirstRequest = resolve),
    );

    // the request of the first update cannot be cancelled, it ends later
    jest
      .spyOn(signingKeysFetch, 'fetchEventsFallOver')
      .mockImplementationOnce(async (startBlock, endBlock) => {
        requestStarted();
        await firstRequest;
        return { events: [], startBlock, endBlock };
      })
      .mockImplementation(async (startBlock, endBlock) => {
        return { events: [], startBlock, endBlock };
      });

    const controller = new AbortController();
    const firstUpdate = signingKeysRegistryService
      .handleNewBlock(modules, controller.signal)
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      );
    await firstRequestStarted;

    // the first run is aborted by its timeout, then the next run updates the cache
    controller.abort(new Error('Timeout: the first run took too long'));
    await signingKeysRegistryService.handleNewBlock(modules, signal);
    expect((await dbService.getHeader()).headers.endBlock).toEqual(
      secondFinalizedBlock,
    );

    const write = jest.spyOn(dbService, 'insertEventsCacheBatch');
    finishFirstRequest();

    // the store rejects the write of the aborted update
    expect(await firstUpdate).toEqual('Timeout: the first run took too long');
    expect(write).toHaveBeenCalledTimes(1);
    await expect(write.mock.results[0].value).rejects.toThrow(
      'Timeout: the first run took too long',
    );
    expect((await dbService.getHeader()).headers.endBlock).toEqual(
      secondFinalizedBlock,
    );
  });

  describe('wasStakingModulesListUpdated', () => {
    const testCases = [
      { previousModules: [], currentModules: [], expected: false },
      { previousModules: [], currentModules: ['1'], expected: true },
      { previousModules: ['1'], currentModules: [], expected: true },
      { previousModules: ['1'], currentModules: ['1'], expected: false },
      { previousModules: ['1'], currentModules: ['2'], expected: true },
      {
        previousModules: ['1', '2', '3'],
        currentModules: ['1', '2'],
        expected: true,
      },
      {
        previousModules: ['1', '2'],
        currentModules: ['1', '2', '3'],
        expected: true,
      },
      {
        previousModules: ['1', '2', '3'],
        currentModules: ['2', '3', '4'],
        expected: true,
      },
      {
        previousModules: ['1', '2'],
        currentModules: ['2', '3'],
        expected: true,
      },
      {
        previousModules: ['1', '2', '3'],
        currentModules: ['4', '5', '6'],
        expected: true,
      },
    ];

    testCases.forEach((testCase, index) => {
      it(`Test case ${index + 1}: previousModules = ${JSON.stringify(
        testCase.previousModules,
      )}, currentModules = ${JSON.stringify(
        testCase.currentModules,
      )}, expected = ${testCase.expected}`, () => {
        const result = signingKeysRegistryService.wasStakingModulesListUpdated(
          testCase.previousModules,
          testCase.currentModules,
        );

        expect(result).toEqual(testCase.expected);
      });
    });
  });
});
