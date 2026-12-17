import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DepositRegistryService } from './deposits-registry.service';
import { DEPOSIT_CACHE_DEFAULT } from './deposits-registry.constants';
import { DepositsRegistryStoreService } from './store/store.service';
import { eventMock1 } from './store/store.fixtures';
import { DepositRegistrySanityCheckerService } from './sanity-checker/sanity-checker.service';
import { BlockchainCheckerService } from './sanity-checker/blockchain-checker/blockchain-checker.service';
import { DepositIntegrityCheckerService } from './sanity-checker/integrity-checker';
import { DepositTree } from './sanity-checker/integrity-checker/deposit-tree';

describe('DepositRegistryService cache recovery', () => {
  const deploymentBlock = 11052984;
  const firstDepositBlock = deploymentBlock + 2500;
  const finalizedBlock = deploymentBlock + 3000;
  const firstDeposit = {
    ...eventMock1,
    depositCount: 0,
    blockNumber: firstDepositBlock,
  };

  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const metric = {
    labels: () => ({ startTimer: () => () => undefined }),
    set: jest.fn(),
  };
  const provider = {
    getNetwork: async () => ({ chainId: 1 }),
    getBlock: async () => ({ number: finalizedBlock, hash: '0x01' }),
  };

  let cacheDir: string;
  const stores: DepositsRegistryStoreService[] = [];

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'deposits-registry-spec-'));
  });

  afterEach(async () => {
    for (const store of stores.splice(0))
      await store.close().catch(() => undefined);
    await rm(cacheDir, { recursive: true, force: true });
  });

  // One daemon process over the same cache directory.
  const startProcess = () => {
    const store = new DepositsRegistryStoreService(
      logger,
      provider as any,
      metric as any,
      metric as any,
      metric as any,
      cacheDir,
      'deposit-cache',
      DEPOSIT_CACHE_DEFAULT,
    );
    stores.push(store);
    const fetcher = {
      getDeploymentBlockByNetwork: async () => deploymentBlock,
      fetchEventsFallOver: jest.fn(
        async (startBlock: number, endBlock: number) => ({
          startBlock,
          endBlock,
          events: [firstDeposit].filter(
            (event) =>
              event.blockNumber >= startBlock && event.blockNumber <= endBlock,
          ),
        }),
      ),
    };
    const sanityChecker = {
      initialize: jest.fn(),
      verifyCacheBlock: () => true,
      addEventGroupToIndex: jest.fn(),
      verifyUpdatedEvents: async () => true,
      verifyFreshEvents: async () => true,
    };
    const registry = new DepositRegistryService(
      logger,
      provider as any,
      {} as any,
      sanityChecker as any,
      fetcher as any,
      store,
      'finalized',
    );
    return { store, fetcher, registry };
  };

  it('should resume after a stop in the empty blocks before the first deposit', async () => {
    // The first process stops after two empty chunks, like a startup error
    // elsewhere that calls process.exit while the cache sync runs.
    const first = startProcess();
    first.fetcher.fetchEventsFallOver.mockImplementation(
      async (startBlock: number, endBlock: number) => {
        if (startBlock > deploymentBlock + 2000) {
          throw new Error('process stopped');
        }
        return { startBlock, endBlock, events: [] };
      },
    );
    await expect(first.registry.initialize()).rejects.toThrow(
      'process stopped',
    );
    // The same headers and no events as in the stuck mainnet cache.
    expect(await first.store.getEventsFromDB()).toEqual({
      headers: {
        startBlock: deploymentBlock,
        endBlock: deploymentBlock + 2000,
      },
      data: [],
      lastValidEvent: undefined,
    });
    await first.store.close();

    const restart = startProcess();
    await restart.registry.initialize();

    expect(restart.fetcher.fetchEventsFallOver).toHaveBeenNthCalledWith(
      1,
      deploymentBlock + 1,
      deploymentBlock + 1000,
    );
    expect(restart.store.getEventsCache().headers).toEqual({
      startBlock: deploymentBlock,
      endBlock: finalizedBlock,
    });
    expect(
      restart.store.getEventsCache().data.map((event) => event.depositCount),
    ).toEqual([0]);
  });

  it('should count invalid events in the cache and in fresh events', async () => {
    const events = [
      { ...firstDeposit, valid: false },
      {
        ...firstDeposit,
        depositCount: 1,
        blockNumber: finalizedBlock + 5,
        valid: false,
      },
      { ...firstDeposit, depositCount: 2, blockNumber: finalizedBlock + 6 },
    ];
    const { fetcher, registry } = startProcess();
    fetcher.fetchEventsFallOver.mockImplementation(
      async (startBlock: number, endBlock: number) => ({
        startBlock,
        endBlock,
        events: events.filter(
          (event) =>
            event.blockNumber >= startBlock && event.blockNumber <= endBlock,
        ),
      }),
    );
    await registry.initialize();

    const result = await registry.getAllDepositedEvents(
      finalizedBlock + 10,
      '0x02',
    );

    expect(result.events.map((event) => event.depositCount)).toEqual([0, 1, 2]);
    expect(result.invalidEventsCount).toBe(2);
  });
});

describe('DepositRegistryService recovery after an incomplete log response', () => {
  const deploymentBlock = 11052984;
  const step = 1000; // DEPOSIT_EVENTS_STEP on mainnet
  const treeError = 'Problem found while forming deposit tree with event';

  const deposit = (depositCount: number, offset: number) => ({
    ...eventMock1,
    depositCount,
    index: String(depositCount),
    blockNumber: deploymentBlock + offset,
    blockHash: `0x${offset}`,
    depositDataRoot: new Uint8Array(32).fill(depositCount + 1),
  });

  // The catch-up reads the chunks (0, 1000], (1000, 2000] and (2000, 3000],
  // counted from the deployment block.
  const chain = [
    deposit(0, 100),
    deposit(1, 1500),
    deposit(2, 1600),
    deposit(3, 1700),
    deposit(4, 2500),
  ];
  const blockOf = (depositCount: number) => chain[depositCount].blockNumber;

  // Deposit root of the chain at the block, as the deposit contract returns it.
  const remoteRootAt = (blockNumber: number) => {
    const tree = new DepositTree();
    for (const event of chain) {
      if (event.blockNumber <= blockNumber) {
        tree.insert(event.depositDataRoot, BigInt(event.depositCount));
      }
    }
    return tree.getRoot();
  };

  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const metric = {
    labels: () => ({ startTimer: () => () => undefined }),
    set: jest.fn(),
    inc: jest.fn(),
  };

  // The RPC node: the finalized block and the deposits its log responses lose.
  const rpc = {
    finalizedBlock: deploymentBlock + step,
    lostOnce: [] as number[],
    lostAlways: [] as number[],
  };
  const provider = {
    getNetwork: async () => ({ chainId: 1 }),
    getBlock: async () => ({
      number: rpc.finalizedBlock,
      hash: String(rpc.finalizedBlock),
    }),
  };

  let cacheDir: string;
  let exitSpy: jest.SpyInstance;
  const stores: DepositsRegistryStoreService[] = [];

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'deposits-registry-spec-'));
    rpc.finalizedBlock = deploymentBlock + step;
    rpc.lostOnce = [];
    rpc.lostAlways = [];
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as any);
  });

  afterEach(async () => {
    exitSpy.mockRestore();
    for (const store of stores.splice(0))
      await store.close().catch(() => undefined);
    await rm(cacheDir, { recursive: true, force: true });
  });

  // One daemon process over the same cache directory. The store, the sanity
  // checker, the integrity checker and the deposit tree are real.
  const startProcess = () => {
    const store = new DepositsRegistryStoreService(
      logger,
      provider as any,
      metric as any,
      metric as any,
      metric as any,
      cacheDir,
      'deposit-cache',
      DEPOSIT_CACHE_DEFAULT,
    );
    stores.push(store);
    const fetcher = {
      getDeploymentBlockByNetwork: async () => deploymentBlock,
      fetchEventsFallOver: jest.fn(
        async (startBlock: number, endBlock: number) => {
          const inRange = chain
            .filter(
              (event) =>
                event.blockNumber >= startBlock &&
                event.blockNumber <= endBlock,
            )
            .map((event) => ({ ...event }));
          const lost = [...rpc.lostAlways, ...rpc.lostOnce];
          const events = inRange.filter(
            (event) => !lost.includes(event.depositCount),
          );
          if (events.length !== inRange.length) rpc.lostOnce = [];
          return { startBlock, endBlock, events };
        },
      ),
    };
    const integrity = new DepositIntegrityCheckerService(logger, {} as any);
    integrity.getDepositRoot = async (blockHash: string) =>
      remoteRootAt(Number(blockHash));
    const sanityChecker = new DepositRegistrySanityCheckerService(
      logger,
      new BlockchainCheckerService(logger),
      integrity,
      metric as any,
      metric as any,
    );
    const registry = new DepositRegistryService(
      logger,
      provider as any,
      {} as any,
      sanityChecker,
      fetcher as any,
      store,
      'finalized',
    );
    return { store, fetcher, integrity, registry };
  };

  // A running daemon with deposit 0 in the cache. The finalized block is then
  // two chunks ahead of the cache.
  const startBehind = async () => {
    const daemon = startProcess();
    await daemon.registry.initialize();
    expect(cachedCounts(daemon.store)).toEqual([0]);
    rpc.finalizedBlock = deploymentBlock + 3 * step;
    return daemon;
  };

  const cachedCounts = (store: DepositsRegistryStoreService) =>
    store.getEventsCache().data.map((event) => event.depositCount);

  const expectMemoryEqualsDisk = async (
    store: DepositsRegistryStoreService,
  ) => {
    const disk = await store.getEventsFromDB();
    expect(disk.headers).toEqual(store.getEventsCache().headers);
    expect(disk.data.map((event) => event.depositCount)).toEqual(
      cachedCounts(store),
    );
  };

  const expectFullCache = async (store: DepositsRegistryStoreService) => {
    expect(cachedCounts(store)).toEqual([0, 1, 2, 3, 4]);
    expect(store.getEventsCache().headers.endBlock).toBe(rpc.finalizedBlock);
    expect((await store.getLastValidEvent())?.depositCount).toBe(4);
  };

  it('should recover in the next cycle when a middle chunk loses its last deposit', async () => {
    const daemon = await startBehind();
    rpc.lostOnce = [3];

    // The chunk without deposit 3 is stored, the next chunk is rejected.
    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(cachedCounts(daemon.store)).toEqual([0, 1, 2]);
    expect(daemon.store.getEventsCache().headers.endBlock).toBe(blockOf(2));
    await expectMemoryEqualsDisk(daemon.store);

    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    await expectFullCache(daemon.store);
    await expectMemoryEqualsDisk(daemon.store);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('should recover in the next cycle when a chunk loses a deposit in the middle', async () => {
    const daemon = await startBehind();
    rpc.lostOnce = [2];

    // Deposit 1 fits the tree, deposit 3 does not: the chunk is rejected half way.
    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(cachedCounts(daemon.store)).toEqual([0]);
    expect(daemon.store.getEventsCache().headers.endBlock).toBe(blockOf(0));

    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    await expectFullCache(daemon.store);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('should recover in the next cycle after an empty response for a middle chunk', async () => {
    const daemon = await startBehind();
    rpc.lostOnce = [1, 2, 3];

    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(cachedCounts(daemon.store)).toEqual([0]);
    expect(daemon.store.getEventsCache().headers.endBlock).toBe(blockOf(0));

    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    await expectFullCache(daemon.store);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('should read the same range again while the responses stay incomplete', async () => {
    const daemon = await startBehind();
    rpc.lostAlways = [3];

    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);

    for (let cycle = 0; cycle < 3; cycle++) {
      daemon.fetcher.fetchEventsFallOver.mockClear();
      await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
      // Every cycle starts right after the last cached deposit.
      expect(daemon.fetcher.fetchEventsFallOver.mock.calls[0][0]).toBe(
        blockOf(2) + 1,
      );
      expect(cachedCounts(daemon.store)).toEqual([0, 1, 2]);
      expect(daemon.store.getEventsCache().headers.endBlock).toBe(blockOf(2));
    }
    expect(exitSpy).not.toHaveBeenCalled();

    rpc.lostAlways = [];
    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    await expectFullCache(daemon.store);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('should recover when the first deposit is lost and the cache is empty', async () => {
    rpc.finalizedBlock = deploymentBlock + 3 * step;
    rpc.lostOnce = [0];

    const daemon = startProcess();
    await expect(daemon.registry.initialize()).rejects.toThrow(treeError);
    expect(cachedCounts(daemon.store)).toEqual([]);
    await expectMemoryEqualsDisk(daemon.store);

    daemon.fetcher.fetchEventsFallOver.mockClear();
    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    // Without a cached event the read starts from the deployment block.
    expect(daemon.fetcher.fetchEventsFallOver.mock.calls[0][0]).toBe(
      deploymentBlock + 1,
    );
    await expectFullCache(daemon.store);
  });

  it('should run one cache update when two guardian cycles overlap', async () => {
    const daemon = await startBehind();
    daemon.fetcher.fetchEventsFallOver.mockClear();

    await expect(
      Promise.all([
        daemon.registry.handleNewBlock(),
        daemon.registry.handleNewBlock(),
      ]),
    ).resolves.toEqual([undefined, undefined]);

    // Two chunks, each read once.
    expect(daemon.fetcher.fetchEventsFallOver).toHaveBeenCalledTimes(2);
    await expectFullCache(daemon.store);
    await expectMemoryEqualsDisk(daemon.store);
  });

  it('should report the tree error when the cursor rewind fails', async () => {
    const daemon = await startBehind();
    rpc.lostOnce = [3];
    jest
      .spyOn(daemon.store, 'rewindHeadersToLastEvent')
      .mockRejectedValueOnce(new Error('db unavailable'));

    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
    // The next cycle moves the cursor back, the one after it recovers.
    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(treeError);
    await expect(daemon.registry.handleNewBlock()).resolves.toBeUndefined();
    await expectFullCache(daemon.store);
  });

  it('should leave the cursor on disk at the last stored deposit when the first sync fails', async () => {
    rpc.finalizedBlock = deploymentBlock + 3 * step;
    rpc.lostOnce = [3];

    const first = startProcess();
    await expect(first.registry.initialize()).rejects.toThrow(treeError);
    expect(exitSpy).not.toHaveBeenCalled();
    // The cursor on disk stays at the last stored deposit.
    expect((await first.store.getEventsFromDB()).headers.endBlock).toBe(
      blockOf(2),
    );
    await first.store.close();

    const restart = startProcess();
    await restart.registry.initialize();
    await expectFullCache(restart.store);
  });

  it('should leave the finalized tree unchanged when a chunk is rejected', async () => {
    const daemon = await startBehind();

    await expect(
      daemon.integrity.putFinalizedEvents([chain[1], chain[3]]),
    ).rejects.toThrow(treeError);

    const tree = await daemon.integrity.putFinalizedEvents([
      chain[1],
      chain[2],
      chain[3],
    ]);
    expect(tree.getRoot()).toBe(remoteRootAt(blockOf(3)));
  });

  it('should still roll back and exit when the last chunk loses a deposit', async () => {
    const daemon = await startBehind();
    rpc.finalizedBlock = deploymentBlock + 2 * step;
    rpc.lostOnce = [3];

    // No later chunk rejects the gap, so the deposit root check finds it.
    await expect(daemon.registry.handleNewBlock()).rejects.toThrow(
      'process.exit called',
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(cachedCounts(daemon.store)).toEqual([0]);
    expect(daemon.store.getEventsCache().headers.endBlock).toBe(blockOf(0));
  });
});
