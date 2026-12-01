const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const compiled = ts.transpileModule(fs.readFileSync('lib/pushToTalk.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
const loaded = { exports: {} };
new Function('exports', 'module', compiled)(loaded.exports, loaded);
const { createPushToTalk } = loaded.exports;

function setup(microphone = async () => {}) {
  const calls = [], errors = [];
  const ptt = createPushToTalk({
    microphone: async (enabled) => { calls.push(enabled); await microphone(enabled); },
    signal: async (action) => { calls.push(action); },
    state: () => {}, error: (error) => errors.push(error),
  });
  return { ptt, calls, errors };
}

test('normal turn publishes then presses, mutes then releases exactly once', async () => {
  const { ptt, calls } = setup();
  await ptt.press();
  await Promise.all([ptt.release(), ptt.release()]);
  assert.deepEqual(calls, [true, 'press', false, 'release']);
});

test('release during microphone permission never leaves the microphone on', async () => {
  let allow;
  const permission = new Promise((resolve) => { allow = resolve; });
  const { ptt, calls } = setup(async (enabled) => { if (enabled) await permission; });
  const opening = ptt.press();
  await Promise.resolve();
  const closing = ptt.release();
  await new Promise(setImmediate);
  allow();
  await Promise.all([opening, closing]);
  assert.deepEqual(calls, [true, false]);
});

test('permission rejection is shown and microphone cleanup completes', async () => {
  const { ptt, calls, errors } = setup(async (enabled) => { if (enabled) throw new Error('Permission denied'); });
  await ptt.press();
  await ptt.release();
  assert.deepEqual(calls, [true, false]);
  assert.equal(errors[0].message, 'Permission denied');
});

test('idle cleanup does not cancel the following press; repeated presses are ignored', async () => {
  const { ptt, calls } = setup();
  void ptt.release();
  await Promise.all([ptt.press(), ptt.press()]);
  await ptt.release();
  assert.deepEqual(calls, [true, 'press', false, 'release']);
});

test('a failed control message stops the microphone and reports the error', async () => {
  const calls = [], errors = [];
  const ptt = createPushToTalk({
    microphone: async (enabled) => calls.push(enabled),
    signal: async () => { throw new Error('Connection lost'); },
    state: () => {}, error: (error) => errors.push(error),
  });
  await ptt.press();
  await ptt.release();
  assert.deepEqual(calls, [true, false]);
  assert.equal(errors[0].message, 'Connection lost');
});

test('prepare publishes then mutes; a press right after prepare keeps the mic on', async () => {
  const idle = setup();
  await idle.ptt.prepare();
  assert.deepEqual(idle.calls, [true, false]);

  let allow;
  const busy = setup((enabled) => enabled && !allow ? new Promise((r) => { allow = r; }) : undefined);
  const warming = busy.ptt.prepare();
  const pressing = busy.ptt.press();
  await new Promise(setImmediate);
  allow();
  await Promise.all([warming, pressing]);
  // Warm-up yields to the press: one publish, never muted, then the press signal.
  assert.deepEqual(busy.calls, [true, 'press']);
});
