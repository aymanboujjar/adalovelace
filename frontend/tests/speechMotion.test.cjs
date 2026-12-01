const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const ts = require('typescript');

function load(file, dependencies = {}) {
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const loaded = { exports: {} };
  new Function('require', 'exports', 'module', compiled)(
    (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    }, loaded.exports, loaded,
  );
  return loaded.exports;
}

const motion = load('lib/speechMotion.ts');
const visemes = load('components/visemeMap.ts');

test('smoothing has the same response at 30, 60 and 120 fps', () => {
  const results = [30, 60, 120].map((fps) => {
    let value = 0;
    for (let i = 0; i < fps; i++) value = motion.damp(value, 1, 12, 1 / fps);
    return value;
  });
  assert.ok(Math.abs(results[0] - results[2]) < 1e-12);
});

test('frame stalls never overshoot a mouth target', () => {
  for (const delta of [1 / 120, 1 / 20, 0.2, 2]) {
    assert.ok(motion.damp(0.1, 0.4, 28, delta) <= 0.4);
    assert.ok(motion.damp(0.4, 0, 28, delta) >= 0);
  }
});

test('audio gate closes in silence and stays bounded for loud audio', () => {
  assert.equal(motion.articulationLevel(0), 0);
  assert.equal(motion.articulationLevel(1), 1);
  assert.ok(motion.articulationLevel(0.04) > 0);
  assert.ok(motion.articulationLevel(0.04) < motion.articulationLevel(0.08));
});

function setup() {
  const room = new EventEmitter();
  const { useLipSync } = load('components/useLipSync.ts', {
    react: { useRef: (current) => ({ current }), useCallback: (fn) => fn, useEffect: (fn) => fn() },
    '@livekit/components-react': { useRoomContext: () => room },
    'livekit-client': { RoomEvent: { TranscriptionReceived: 'text', ParticipantAttributesChanged: 'attributes' } },
    './visemeMap': visemes,
    '@/lib/speechMotion': motion,
    '@/lib/livekitParticipants': { isVoiceAgentParticipant: (participant) => participant.identity === 'agent' },
  });
  const hook = useLipSync();
  const say = (text) => room.emit('text', [{ id: 'segment', text }], { identity: 'agent' });
  const advance = (volume, frames = 20) => {
    for (let i = 0; i < frames; i++) hook.consumeVisemes({ current: { volume } }, 1 / 60);
    return hook.lipSyncRef.current;
  };
  return { room, say, advance };
}

test('a growing transcription segment updates articulation instead of being ignored', () => {
  const { say, advance } = setup();
  say('a');
  const initial = advance(0.25).morphWeights.mouthPucker ?? 0;
  say('a u');
  assert.ok(advance(0.25).morphWeights.mouthPucker > initial + 0.1);
});

test('silence closes the mouth even with text still queued', () => {
  const { say, advance } = setup();
  say('a very long sentence with lots of remaining words');
  assert.equal(advance(0.25).active, true);
  const quiet = advance(0, 60);
  assert.equal(quiet.active, false);
  assert.ok(Object.values(quiet.morphWeights).every((weight) => weight < 0.001));
});

test('an interrupted reply discards queued mouth shapes', () => {
  const { room, say, advance } = setup();
  say('Hello there');
  advance(0.25);
  room.emit('attributes', { 'lk.agent.state': 'listening' }, { identity: 'agent' });
  assert.equal(advance(0.25).active, false);
});
