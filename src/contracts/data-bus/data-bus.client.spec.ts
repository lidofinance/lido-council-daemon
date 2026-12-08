import { BigNumber, utils, Wallet } from 'ethers';
import { DataBusClient } from './data-bus.client';

const gwei = (value: string) => utils.parseUnits(value, 'gwei');

const DATA_BUS_ADDRESS = '0x37De961D6bb5865867aDd416be07189D2Dd960e6';
const PING = { blockNumber: 1, app: { version: '0x' + '0'.repeat(64) } };

/** Signs a ping with a wallet on a fake chain and returns the signed fields. */
const signPing = async (baseFee?: BigNumber, priorityFee?: BigNumber) => {
  let signed = '';
  const provider = {
    _isProvider: true,
    getTransactionCount: async () => 7,
    getNetwork: async () => ({ chainId: 10 }),
    estimateGas: async () => BigNumber.from(31330),
    resolveName: async (address: string) => address,
    getBlock: async () => ({ baseFeePerGas: baseFee }),
    // the default fee estimate of ethers v5
    getFeeData: async () => ({
      gasPrice: gwei('3'),
      maxPriorityFeePerGas: baseFee ? gwei('1.5') : null,
      maxFeePerGas: baseFee ? baseFee.mul(2).add(gwei('1.5')) : null,
    }),
    sendTransaction: async (raw: string) => {
      signed = raw;
      return { hash: utils.keccak256(raw), wait: async () => undefined };
    },
    waitForTransactionWithFallback: async () => undefined,
  };
  const wallet = new Wallet('0x' + '1'.repeat(64), provider as any);

  const client = new DataBusClient(DATA_BUS_ADDRESS, wallet, priorityFee);
  await client.sendMessage('MessagePingV1', PING);

  return utils.parseTransaction(signed);
};

describe('DataBusClient fee', () => {
  it('keeps the wallet default without a configured priority fee', async () => {
    const tx = await signPing(gwei('0.5'));

    expect(tx.maxPriorityFeePerGas).toEqual(gwei('1.5'));
    expect(tx.maxFeePerGas).toEqual(gwei('2.5'));
  });

  it('pays a configured priority fee below the default', async () => {
    const tx = await signPing(gwei('0.5'), gwei('0.001'));

    expect(tx.maxPriorityFeePerGas).toEqual(gwei('0.001'));
    expect(tx.maxFeePerGas).toEqual(gwei('1.001'));
  });

  it('keeps the fee cap above a priority fee higher than the default on a low base fee chain', async () => {
    const tx = await signPing(gwei('0.5'), gwei('25'));

    expect(tx.maxPriorityFeePerGas).toEqual(gwei('25'));
    expect(tx.maxFeePerGas).toEqual(gwei('26'));
  });

  it('leaves the price to the wallet on a chain with no base fee', async () => {
    const tx = await signPing(undefined, gwei('25'));

    expect(tx.gasPrice).toEqual(gwei('3'));
    expect(tx.maxPriorityFeePerGas).toBeUndefined();
  });
});
