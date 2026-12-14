import { OneAtTime, OneAtTimeCallId } from './one-at-time';

class TestOneAtTime {
  public value;
  public oneAtTimeCallId = new Map<number, number>();

  public executionLog: string[] = [];

  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  @OneAtTime(2000)
  async test(value: number) {
    this.executionLog.push(`start-${value}`);
    this.value = value;

    await this.sleep(1000);
    this.executionLog.push(`end-${value}`);
  }

  @OneAtTime(2000)
  async testOneAtTimeCallId(@OneAtTimeCallId id, value) {
    this.executionLog.push(`start-${id}-${value}`);
    this.oneAtTimeCallId.set(id, value);

    await this.sleep(1000);
    this.executionLog.push(`end-${id}-${value}`);
  }
}

it('OneAtTime', async () => {
  const testOneAtTime = new TestOneAtTime();

  testOneAtTime.test(1);
  testOneAtTime.test(2);

  await testOneAtTime.sleep(1100);

  expect(testOneAtTime.value).toEqual(1);
  expect(testOneAtTime.executionLog).toEqual(['start-1', 'end-1']);

  testOneAtTime.executionLog = [];
  await testOneAtTime.test(2);

  expect(testOneAtTime.value).toEqual(2);
  expect(testOneAtTime.executionLog).toEqual(['start-2', 'end-2']);
});

it('StakingModuleId', async () => {
  const testOneAtTime = new TestOneAtTime();

  expect(testOneAtTime.oneAtTimeCallId.get(1)).toBeUndefined();
  expect(testOneAtTime.oneAtTimeCallId.get(2)).toBeUndefined();

  testOneAtTime.testOneAtTimeCallId(1, 1);
  testOneAtTime.testOneAtTimeCallId(1, 2);
  testOneAtTime.testOneAtTimeCallId(2, 2);

  await testOneAtTime.sleep(1500);

  expect(testOneAtTime.executionLog.length).toEqual(4);
  expect(testOneAtTime.executionLog).toEqual(
    expect.arrayContaining(['start-1-1', 'end-1-1', 'start-2-2', 'end-2-2']),
  );

  expect(testOneAtTime.oneAtTimeCallId.get(1)).toEqual(1);
  expect(testOneAtTime.oneAtTimeCallId.get(2)).toEqual(2);

  testOneAtTime.executionLog = [];
  await testOneAtTime.testOneAtTimeCallId(1, 2);

  expect(testOneAtTime.executionLog.length).toEqual(2);
  expect(testOneAtTime.executionLog).toEqual(
    expect.arrayContaining(['start-1-2', 'end-1-2']),
  );
  expect(testOneAtTime.oneAtTimeCallId.get(1)).toEqual(2);
});

class TestAbortSignal {
  public logger = { error: jest.fn(), debug: jest.fn() };
  public signals: Array<AbortSignal | undefined> = [];
  public argsCount: number[] = [];
  public finished = 0;
  public stopped: unknown[] = [];
  public gates: Array<() => void> = [];

  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  public defaults: Array<[number, AbortSignal | undefined]> = [];

  // a parameter with a default value stands before the signal
  @OneAtTime(50, { abortSignalIndex: 1 })
  async withDefault(value = 7, signal?: AbortSignal) {
    this.defaults.push([value, signal]);
  }

  @OneAtTime(50, { abortSignalIndex: 1 })
  async withSignal(_value: number, signal?: AbortSignal) {
    this.signals.push(signal);
    await new Promise<void>((resolve) => this.gates.push(resolve));

    try {
      signal?.throwIfAborted();
    } catch (error) {
      this.stopped.push(error);
      throw error;
    }

    this.finished++;
  }

  @OneAtTime(50)
  async withoutSignal(...args: unknown[]) {
    this.argsCount.push(args.length);
  }
}

describe('OneAtTime with abortSignalIndex', () => {
  it('puts the signal at its index and keeps the other arguments', async () => {
    const test = new TestAbortSignal();

    await test.withDefault();
    await test.withDefault(3);

    expect(test.defaults.map(([value]) => value)).toEqual([7, 3]);
    expect(test.defaults[0][1]).toBeInstanceOf(AbortSignal);
    expect(test.defaults[1][1]).toBeInstanceOf(AbortSignal);
    expect(test.defaults[1][1]).not.toBe(test.defaults[0][1]);
  });

  it('passes a signal that stays active while the call is in time', async () => {
    const test = new TestAbortSignal();

    const call = test.withSignal(1);
    test.gates[0]();
    await call;

    expect(test.signals[0]).toBeInstanceOf(AbortSignal);
    expect(test.signals[0]?.aborted).toBe(false);
    expect(test.finished).toBe(1);
    expect(test.logger.error).not.toHaveBeenCalled();
  });

  it('aborts the signal on the timeout, and the call that checks it stops', async () => {
    const test = new TestAbortSignal();

    // the wrapper ends on the timeout, the method is still waiting
    await test.withSignal(1);
    expect(test.logger.error).toHaveBeenCalledTimes(1);
    expect(test.signals[0]?.aborted).toBe(true);
    expect(String(test.signals[0]?.reason)).toContain(
      'Timeout: withSignal took longer than 50ms',
    );

    // the next call starts and gets its own active signal
    const next = test.withSignal(2);
    expect(test.signals.length).toBe(2);
    expect(test.signals[1]?.aborted).toBe(false);

    // the first call wakes up, sees the abort and stops
    test.gates[0]();
    await test.sleep(0);
    expect(test.stopped.length).toBe(1);
    expect(test.finished).toBe(0);

    test.gates[1]();
    await next;
    expect(test.finished).toBe(1);
  });

  it('does not pass a signal without the option', async () => {
    const test = new TestAbortSignal();

    await test.withoutSignal(1, 2);

    expect(test.argsCount).toEqual([2]);
  });
});
