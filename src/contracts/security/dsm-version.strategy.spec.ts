import { Wallet, constants, utils } from 'ethers';
import { SecurityV5Abi__factory } from 'generated';
import { getDsmStrategy } from './dsm-version.strategy';

const guardianAddress = Wallet.createRandom().address;
const prefix = utils.hexZeroPad('0x1', 32);
const blockHash = utils.hexZeroPad('0x3', 32);

describe('getDsmStrategy', () => {
  it.each([5, 6])('supports DSM v%i with the delegate wallet', (version) => {
    expect(getDsmStrategy(version).signer).toBe('delegate');
  });

  it.each([3, 4, 7])('rejects DSM v%i', (version) => {
    expect(() => getDsmStrategy(version)).toThrow(
      `Unsupported DSM contract version: ${version}`,
    );
  });

  // The packing that DepositSecurityModule v6 hashes before the ERC-1271 check
  it('signs the DSM v6 digests', () => {
    const strategy = getDsmStrategy(6);

    expect(
      strategy.depositDigest({
        prefix,
        guardianAddress,
        blockNumber: 10,
        blockHash,
        depositRoot: utils.hexZeroPad('0x4', 32),
        stakingModuleId: 4,
        nonce: 2,
      }),
    ).toBe(
      utils.solidityKeccak256(
        [
          'bytes32',
          'address',
          'uint256',
          'bytes32',
          'bytes32',
          'uint256',
          'uint256',
        ],
        [
          prefix,
          guardianAddress,
          10,
          blockHash,
          utils.hexZeroPad('0x4', 32),
          4,
          2,
        ],
      ),
    );
    expect(
      strategy.pauseDigest({ prefix, guardianAddress, blockNumber: 10 }),
    ).toBe(
      utils.solidityKeccak256(
        ['bytes32', 'address', 'uint256'],
        [prefix, guardianAddress, 10],
      ),
    );
    expect(
      strategy.unvetDigest({
        prefix,
        guardianAddress,
        blockNumber: 10,
        blockHash,
        stakingModuleId: 4,
        nonce: 2,
        operatorIds: '0x0000000000000001',
        vettedKeysByOperator: '0x00000000000000000000000000000002',
      }),
    ).toBe(
      utils.solidityKeccak256(
        [
          'bytes32',
          'address',
          'uint256',
          'bytes32',
          'uint256',
          'uint256',
          'bytes',
          'bytes',
        ],
        [
          prefix,
          guardianAddress,
          10,
          blockHash,
          4,
          2,
          '0x0000000000000001',
          '0x00000000000000000000000000000002',
        ],
      ),
    );
  });

  it('sends a DSM v6 pause through DelegationContract.execute', async () => {
    const execute = jest.fn().mockResolvedValue({});
    const dsmAddress = Wallet.createRandom().address;

    await getDsmStrategy(6).sendPause(
      { dsm: {} as any, delegation: () => ({ execute }) as any, dsmAddress },
      10,
      {} as any,
    );

    expect(execute).toHaveBeenCalledWith(
      dsmAddress,
      SecurityV5Abi__factory.createInterface().encodeFunctionData(
        'pauseDeposits',
        [10, { guardian: constants.AddressZero, signature: '0x' }],
      ),
      { value: 0 },
    );
  });
});
