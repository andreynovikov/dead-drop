import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Slots } from '../../../web/src/core/slots.ts';

/** A task that runs until `finish()` is called, recording when it started. */
function task(log: string[], name: string) {
  let finish = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    run: async () => {
      log.push(name);
      await done;
      return name;
    },
    finish: () => finish(),
  };
}

describe('Slots', () => {
  test('runs at most `size` tasks at once, the rest in order as slots free up', async () => {
    const slots = new Slots(2);
    const log: string[] = [];
    const tasks = ['a', 'b', 'c', 'd'].map((name) => task(log, name));
    const results = tasks.map((t) => slots.run(t.run));
    await tick();
    assert.deepEqual(log, ['a', 'b']);
    tasks[1]?.finish();
    await tick();
    assert.deepEqual(log, ['a', 'b', 'c']);
    tasks[0]?.finish();
    await tick();
    assert.deepEqual(log, ['a', 'b', 'c', 'd']);
    for (const t of tasks) t.finish();
    assert.deepEqual(await Promise.all(results), ['a', 'b', 'c', 'd']);
  });

  test('a task that fails frees its slot', async () => {
    const slots = new Slots(1);
    await assert.rejects(
      slots.run(async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await slots.run(async () => 'next'), 'next');
  });

  test('a waiter whose signal aborts leaves the line; the others keep their turn', async () => {
    const slots = new Slots(1);
    const log: string[] = [];
    const first = task(log, 'first');
    const running = slots.run(first.run);
    const controller = new AbortController();
    const quitter = slots.run(task(log, 'quitter').run, controller.signal);
    const patient = task(log, 'patient');
    const waiting = slots.run(patient.run);
    controller.abort(new Error('stop'));
    await assert.rejects(quitter, /stop/);
    first.finish();
    await running;
    await tick();
    assert.deepEqual(log, ['first', 'patient']);
    patient.finish();
    await waiting;
    await assert.rejects(
      slots.run(async () => 'never', AbortSignal.abort(new Error('late'))),
      /late/,
    );
  });
});
