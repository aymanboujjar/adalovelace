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

test('concurrent kiosk connections dispatch one agent', async () => {
  const api = route();
  await Promise.all([api.post({}), api.post({})]);
  assert.equal(api.created(), 1);
});

test('phone connection does not dispatch another agent', async () => {
  const api = route();
  await api.post({ skipAgentDispatch: true });
  assert.equal(api.created(), 0);
});

test('a pending assignment prevents duplicate dispatch', async () => {
  const api = route([{ agentName: 'default', state: { jobs: [] } }]);
  await api.post({});
  assert.equal(api.created(), 0);
});

test('an ended assignment allows the worker to be dispatched again', async () => {
  const api = route([{ agentName: 'default', state: { jobs: [{ state: { endedAt: 123n } }] } }]);
  await api.post({});
  assert.equal(api.created(), 1);
});
