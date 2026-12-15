import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHydrogenChoice } from '../host/gpt_worker.mjs';
import { buildAgyExecutionArgs } from '../host/executor_adapter.mjs';

test('session Hydrogen choice passes both CLI flags and preserves safeguards', () => {
  const room = { executor: { sandbox: true } };
  applyHydrogenChoice(room, undefined);
  assert.deepEqual(room.executor, { sandbox: true });
  for (const level of ['low', 'medium', 'high', 'xhigh']) {
    applyHydrogenChoice(room, level);
    const { args } = buildAgyExecutionArgs({ ...room.executor, promptText: 'fixture' });
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-hydrogen-' + level);
    assert.equal(args[args.indexOf('--effort') + 1], level);
    assert.ok(args.includes('--sandbox'));
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  }
  assert.throws(() => applyHydrogenChoice(room, 'invalid'), /INVALID_HYDROGEN_LEVEL/);
});

test('optional family selection uses CLI model id and validates input', () => {
  const room = {};
  applyHydrogenChoice(room, 'medium', 'gemini-4-hydrogen');
  assert.equal(room.executor.model, 'gemini-4-hydrogen-medium');
  applyHydrogenChoice(room, 'low', 'claude-sonnet-5-5');
  assert.equal(room.executor.model, 'claude-sonnet-5-5-low');
  assert.throws(() => applyHydrogenChoice(room, 'low', '--invalid'), /INVALID_MODEL_FAMILY/);
});
