const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

function route(existing = []) {
  let created = 0;
  const sdk = {
    AccessToken: class { addGrant() {} async toJwt() { return 'test-token'; } },
    RoomServiceClient: class {
      async createRoom() { await new Promise(setImmediate); }
      async listParticipants() { return []; }
    },
    AgentDispatchClient: class {
      async listDispatch() { return existing; }
      async createDispatch() { created++; return {}; }
    },
  };
  const source = ts.transpileModule(fs.readFileSync('app/api/livekit-token/route.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const loaded = { exports: {} };
  const fakeRequire = (name) => name === 'next/server'
    ? { NextResponse: { json: (body) => body } } : sdk;
  new Function('require', 'exports', 'module', source)(fakeRequire, loaded.exports, loaded);
  return { post: (body) => loaded.exports.POST({ json: async () => body }), created: () => created };
}

process.env.LIVEKIT_API_KEY = 'test-key';
process.env.LIVEKIT_API_SECRET = 'test-secret';
process.env.LIVEKIT_URL = 'wss://test.invalid';
process.env.LIVEKIT_AGENT_NAME = 'default';
const ROOM = 'ada-test1234';

test('concurrent kiosk connections dispatch one agent', async () => {
  const api = route();
  await Promise.all([api.post({ roomName: ROOM }), api.post({ roomName: ROOM })]);
  assert.equal(api.created(), 1);
});

test('phone connection does not dispatch another agent', async () => {
  const api = route();
  await api.post({ roomName: ROOM, skipAgentDispatch: true });
  assert.equal(api.created(), 0);
});

test('a pending assignment prevents duplicate dispatch', async () => {
  const api = route([{ agentName: 'default', state: { jobs: [] } }]);
  await api.post({ roomName: ROOM });
  assert.equal(api.created(), 0);
});

test('an ended assignment allows the worker to be dispatched again', async () => {
  const api = route([{ agentName: 'default', state: { jobs: [{ state: { endedAt: 123n } }] } }]);
  await api.post({ roomName: ROOM });
  assert.equal(api.created(), 1);
});

test('missing or shared room is rejected without dispatching', async () => {
  const api = route();
  for (const body of [{}, { roomName: 'voice-agent-room' }]) {
    const res = await api.post(body);
    assert.match(res.error, /room/i);
  }
  assert.equal(api.created(), 0);
});
