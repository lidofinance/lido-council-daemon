import { constants, Transaction, utils, Wallet } from 'ethers';
import { LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { ConfigModule, Configuration } from 'common/config';
import { LoggerModule } from 'common/logger';
import { PrometheusModule } from 'common/prometheus';
import { DataBusModule, DataBusService } from 'contracts/data-bus';
import { DATA_BUS_ADDRESS } from 'contracts/data-bus/data-bus.constants';
import {
  GuardianExecutionContext,
  SecurityModule,
  SecurityService,
} from 'contracts/security';
import { RepositoryModule, RepositoryService } from 'contracts/repository';
import {
  DelegationContractAbi__factory,
  SecurityAbi__factory,
  SecurityV5Abi__factory,
} from 'generated';
import { MessageType } from 'messages';
import { DATA_BUS_PROVIDER_TOKEN, MockProviderModule } from 'provider';
import { sleep } from 'utils';
import { WalletService } from 'wallet';
import { WALLET_PRIVATE_KEYS } from 'wallet/wallet.constants';
import { NonceManagerWallet } from './nonce-manager-wallet';

const BUS = utils.hexZeroPad('0xb5', 20);
const DSM = utils.hexZeroPad('0xd5', 20);
const GUARDIAN = utils.hexZeroPad('0x9a', 20);

const FIRST_NONCE = 5;
const NETWORK_LATENCY_MS = 20;

const delegationInterface = DelegationContractAbi__factory.createInterface();
const dsmInterface = SecurityV5Abi__factory.createInterface();

const hashOf = (blockNumber: number) =>
  utils.hexZeroPad(utils.hexlify(blockNumber), 32);
const rpcError = (message: string, data?: string) => ({
  code: data ? 3 : -32000,
  message,
  data,
});
const silentLogger = {
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface PooledTx extends Transaction {
  hash: string;
  addedAt: number;
}

/** A chain with one account behind real providers: only the HTTP is fake. */
class FakeChain {
  head = 100;
  minedNonce = FIRST_NONCE;
  pool = new Map<number, PooledTx>();

  accepted: string[] = [];
  events: string[] = [];
  nonceTags: string[] = [];

  /** How long the `pending` nonce misses a transaction that is in the pool. */
  poolLagMs = 0;
  /** Runs before the node looks at a transaction. */
  beforeAccept: (kind: string) => Promise<void> = async () => undefined;
  /** Runs after the node accepts a transaction, before it answers. */
  afterAccept: (kind: string) => Promise<void> = async () => undefined;

  constructor(readonly chainId: number) {}

  connect() {
    const provider = new SimpleFallbackJsonRpcBatchProvider(
      {
        urls: ['http://localhost'],
        network: this.chainId,
        maxRetries: 1,
        logRetries: false,
      },
      silentLogger as any,
    );
    jest
      .spyOn((provider as any).fallbackProviders[0].provider, 'fetchJson')
      .mockImplementation(async (_: unknown, json: any) => {
        await sleep(NETWORK_LATENCY_MS);
        return Promise.all(
          JSON.parse(json).map(async ({ id, method, params }) => {
            try {
              return { id, result: await this.handle(method, params) };
            } catch (error) {
              return { id, error };
            }
          }),
        );
      });
    return provider;
  }

  private kindOf(to: string, data: string) {
    if (to.toLowerCase() === BUS) return 'bus';
    const { args } = delegationInterface.parseTransaction({ data });
    const call = dsmInterface.parseTransaction({ data: args[1] });
    return call.name === 'pauseDeposits' ? 'pause' : 'unvet';
  }

  private async handle(method: string, params: any[]) {
    switch (method) {
      case 'eth_chainId':
        return utils.hexValue(this.chainId);
      case 'net_version':
        return String(this.chainId);
      case 'eth_blockNumber':
        return utils.hexValue(this.head);
      case 'eth_gasPrice':
        return utils.hexValue(utils.parseUnits('2', 'gwei'));
      case 'eth_getBalance':
        return utils.hexValue(utils.parseEther('100'));
      case 'eth_getBlockByNumber':
        return {
          number: utils.hexValue(this.head),
          hash: hashOf(this.head),
          parentHash: hashOf(this.head - 1),
          timestamp: '0x1',
          difficulty: '0x0',
          gasLimit: '0x1',
          gasUsed: '0x1',
          miner: constants.AddressZero,
          extraData: '0x',
          transactions: [],
          baseFeePerGas: utils.hexValue(utils.parseUnits('1', 'gwei')),
        };
      case 'eth_getTransactionCount':
        return this.countTransactions(params[1]);
      case 'eth_estimateGas':
        return '0x5208';
      case 'eth_sendRawTransaction':
        return this.acceptTransaction(params[0]);
      case 'eth_getTransactionReceipt':
        return null;
      default:
        throw rpcError(`${method} is not supported`);
    }
  }

  private countTransactions(tag: string) {
    this.nonceTags.push(tag);
    let nonce = this.minedNonce;
    if (tag === 'pending') {
      const isCounted = (tx?: PooledTx) =>
        tx && Date.now() - tx.addedAt >= this.poolLagMs;
      while (isCounted(this.pool.get(nonce))) nonce++;
    }
    return utils.hexValue(nonce);
  }

  private async acceptTransaction(raw: string) {
    const tx = utils.parseTransaction(raw);
    const kind = this.kindOf(tx.to as string, tx.data);
    const name = `${kind}:${tx.nonce}`;
    try {
      await this.beforeAccept(kind);
      if (tx.nonce < this.minedNonce) throw rpcError('nonce too low');

      const rival = this.pool.get(tx.nonce);
      const minimalFee = rival?.maxFeePerGas?.mul(110).div(100) ?? 0;
      if (tx.maxFeePerGas?.lt(minimalFee)) {
        throw rpcError('replacement transaction underpriced');
      }
    } catch (error) {
      this.events.push(`${name} refused`);
      throw error;
    }

    this.pool.set(tx.nonce, {
      ...tx,
      hash: tx.hash as string,
      addedAt: Date.now(),
    });
    this.accepted.push(name);
    this.events.push(`${name} accepted`);
    await this.afterAccept(kind);
    return tx.hash;
  }
}

describe('Transactions of one delegate wallet', () => {
  const never = () => new Promise<void>(() => undefined);
  const delegate = Wallet.createRandom();
  const signature = utils.splitSignature('0x' + '11'.repeat(64) + '1b');
  const context: GuardianExecutionContext = {
    dsmAddress: DSM,
    dsmVersion: 5,
    delegateAddress: delegate.address,
    guardianAddress: GUARDIAN,
    guardianIndex: 0,
    mode: 'edf',
  };

  let securityService: SecurityService;
  let dataBusService: DataBusService;
  let walletService: WalletService;
  let loggerService: LoggerService;
  let providers: SimpleFallbackJsonRpcBatchProvider[];

  const setUp = async (dsmChain: FakeChain, busChain: FakeChain) => {
    providers = [dsmChain.connect(), busChain.connect()];
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(),
        MockProviderModule.forRoot(),
        LoggerModule,
        PrometheusModule,
        RepositoryModule,
        SecurityModule,
        DataBusModule.register(),
      ],
    })
      .overrideProvider(SimpleFallbackJsonRpcBatchProvider)
      .useValue(providers[0])
      .overrideProvider(DATA_BUS_PROVIDER_TOKEN)
      .useValue(providers[1])
      .overrideProvider(DATA_BUS_ADDRESS)
      .useValue(BUS)
      .overrideProvider(WALLET_PRIVATE_KEYS)
      .useValue([delegate.privateKey])
      .compile();

    Object.assign(moduleRef.get(Configuration), {
      CHAIN_ID: dsmChain.chainId,
      EVM_CHAIN_DATA_BUS_CHAIN_ID: busChain.chainId,
    });
    securityService = moduleRef.get(SecurityService);
    dataBusService = moduleRef.get(DataBusService);
    walletService = moduleRef.get(WalletService);
    loggerService = moduleRef.get(WINSTON_MODULE_NEST_PROVIDER);

    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(loggerService, level).mockImplementation(() => undefined);
    }
    jest
      .spyOn(moduleRef.get(RepositoryService), 'getCachedDSMContract')
      .mockReturnValue(SecurityAbi__factory.connect(DSM, providers[0]));
    jest
      .spyOn(dataBusService, 'subscribeToEVMChainUpdates')
      .mockImplementation(() => undefined);

    const initialized = dataBusService.initialize();
    await pass(1_000);
    await initialized;
    dsmChain.nonceTags = [];
    busChain.nonceTags = [];
  };

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  // The daemon starts the direct transactions without waiting for them
  const sendPause = () => {
    void securityService.pauseDeposits(99, signature, context);
  };
  const sendUnvet = (blockNumber: number, stakingModuleId = 1) => {
    void securityService.unvetSigningKeys(
      1,
      blockNumber,
      hashOf(blockNumber),
      stakingModuleId,
      '0x0000000000000001',
      '0x00000000000000000000000000000002',
      signature,
      context,
    );
  };
  const sendBusMessage = () => {
    dataBusService
      .publish({
        type: MessageType.PING,
        blockNumber: 99,
        guardianIndex: 0,
        guardianAddress: GUARDIAN,
        app: { version: '1.0.0' },
      } as any)
      .catch(() => undefined);
  };
  const direct = {
    pause: sendPause,
    unvet: () => sendUnvet(99),
  };

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
  });

  afterEach(async () => {
    providers.forEach((provider) => provider.removeAllListeners());
    // OneAtTime is shared by all instances: let its timeout free the methods
    await pass(10 * 60_000);
    jest.useRealTimers();
  });

  describe('when the Data Bus and the DSM share a chain', () => {
    let chain: FakeChain;

    beforeEach(async () => {
      chain = new FakeChain(1);
      await setUp(chain, chain);
    });

    it.each(['unvet', 'pause'] as const)(
      'gives different nonces to concurrent transactions: %s and a bus message',
      async (kind) => {
        direct[kind]();
        sendBusMessage();
        await pass(2_000);

        expect(chain.events).toEqual([
          expect.stringMatching(/:5 accepted$/),
          expect.stringMatching(/:6 accepted$/),
        ]);
        expect(chain.events.join()).toContain('bus');
        expect(chain.events.join()).toContain(kind);
      },
    );

    it('gives different nonces to concurrent transactions: pause and unvet', async () => {
      sendUnvet(99);
      sendPause();
      await pass(2_000);

      expect(chain.events).toEqual(['unvet:5 accepted', 'pause:6 accepted']);
    });

    it.each(['unvet', 'pause'] as const)(
      'does not wait for a bus message to be mined or counted by the node: %s',
      async (kind) => {
        chain.poolLagMs = 3_000;
        sendBusMessage();
        await pass(1_000);
        direct[kind]();
        await pass(1_000);

        expect(chain.events).toEqual(['bus:5 accepted', `${kind}:6 accepted`]);
      },
    );

    it('gives a pause the nonce of a bus message that the node refuses', async () => {
      chain.beforeAccept = async (kind) => {
        if (kind !== 'bus') return;
        await sleep(500);
        throw rpcError('insufficient funds for gas * price + value');
      };
      sendBusMessage();
      await pass(100);
      sendPause();
      await pass(2_000);

      expect(chain.events).toEqual(['bus:5 refused', 'pause:5 accepted']);
    });

    it('stops waiting for a bus broadcast that hangs before the node gets it', async () => {
      chain.beforeAccept = (kind) =>
        kind === 'bus' ? never() : Promise.resolve();
      sendBusMessage();
      sendPause();
      sendUnvet(99);
      await pass(2_000);
      expect(chain.events).toEqual([]);

      await pass(8_000);
      expect(chain.events).toEqual(['pause:5 accepted', 'unvet:6 accepted']);
    });

    it('sends a pause behind a bus broadcast that hangs after the node got it', async () => {
      chain.afterAccept = (kind) =>
        kind === 'bus' ? never() : Promise.resolve();
      sendBusMessage();
      sendPause();
      await pass(10_000);

      expect(chain.events).toEqual(['bus:5 accepted', 'pause:6 accepted']);
    });

    it('moves a bus message past an unvet for as long as the unvet is in flight', async () => {
      sendUnvet(99);
      await pass(60_000);
      sendBusMessage();
      await pass(1_000);
      expect(chain.events).toEqual(['unvet:5 accepted', 'bus:6 accepted']);

      // the node drops both, and the bus message times out
      chain.pool.clear();
      await pass(60_000);
      sendBusMessage();
      await pass(1_000);
      expect(chain.events.slice(2)).toEqual(['bus:5 accepted']);
    });

    // Pins the behaviour of a plain wallet
    it('reuses the nonce of a stuck bus message for the next one, also with an unvet behind it', async () => {
      sendBusMessage();
      await pass(1_000);
      sendUnvet(99);
      await pass(62_000);
      expect(chain.accepted).toEqual(['bus:5', 'unvet:6']);

      chain.pool.delete(5);
      sendBusMessage();
      await pass(1_000);
      expect(chain.accepted).toEqual(['bus:5', 'unvet:6', 'bus:5']);
    });
  });

  describe('when the Data Bus and the DSM are on different chains', () => {
    // Pins the behaviour of a plain wallet
    it.each(['unvet', 'pause'] as const)(
      'sends each transaction at once with its own nonce source: %s and a bus message',
      async (kind) => {
        const dsmChain = new FakeChain(1);
        const busChain = new FakeChain(100);
        await setUp(dsmChain, busChain);
        busChain.beforeAccept = never;

        sendBusMessage();
        direct[kind]();
        await pass(1_000);

        expect(dsmChain.accepted).toEqual([`${kind}:5`]);
        expect(dsmChain.nonceTags).toEqual(['pending']);
        expect(busChain.nonceTags).toEqual(['latest']);
        expect(walletService.wallet).not.toBeInstanceOf(NonceManagerWallet);
      },
    );
  });
});
