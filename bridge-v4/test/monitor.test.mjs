import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExtensionLedger } from '../host/ledger.mjs';
import { deriveProjectStatusesFromLedger, filterSnapshotAfterBaseline } from '../host/gpt_worker.mjs';
import { publishHeartbeat, publishProjectStatus } from '../host/heartbeat.mjs';
import { runPilotProjectVerification } from '../host/pilot_verifier.mjs';

test('filterSnapshotAfterBaseline retains only latest finalized assistant turn with BRIDGE_PLAN marker before baseline', () => {
  const snapshot = {
    roomId: 'room-1',
    turns: [
      { turnIndex: 0, role: 'user', text: 'approve' },
      { turnIndex: 1, role: 'assistant', text: '<<<BRIDGE_PLAN>>>\nOld plan v1\n<<<END_BRIDGE_PLAN>>>' },
      { turnIndex: 2, role: 'user', text: 'approve old plan' },
      { turnIndex: 3, role: 'assistant', text: 'Arbitrary assistant reply without marker' },
      { turnIndex: 4, role: 'assistant', text: 'Streaming draft...', isStreaming: true },
      { turnIndex: 5, role: 'user', text: 'approve after rename' },
      { turnIndex: 6, role: 'assistant', text: 'Post-rename reply' },
    ],
  };
  const baseline = { baseline_max_turn_index: 4 };
  const filtered = filterSnapshotAfterBaseline(snapshot, baseline);
  assert.deepEqual(
    filtered.turns.map((t) => ({ turnIndex: t.turnIndex, role: t.role, text: t.text })),
    [
      { turnIndex: 1, role: 'assistant', text: '<<<BRIDGE_PLAN>>>\nOld plan v1\n<<<END_BRIDGE_PLAN>>>' },
      { turnIndex: 5, role: 'user', text: 'approve after rename' },
      { turnIndex: 6, role: 'assistant', text: 'Post-rename reply' },
    ]
  );
});

test('deriveProjectStatusesFromLedger derives per-eligible-room uppercase statuses with no cross-room status', () => {
  const rooms = [
    { room_id: 'r1', eligible: 1, extracted_project_id: 'proj1', latest_snapshot_json: JSON.stringify({ isStreaming: false, turns: [] }) },
    { room_id: 'r2', eligible: 1, extracted_project_id: 'proj2', latest_snapshot_json: JSON.stringify({ isStreaming: false, turns: [] }) },
    { room_id: 'r3', eligible: 1, extracted_project_id: 'proj3', latest_snapshot_json: JSON.stringify({ isStreaming: true, turns: [] }) },
    { room_id: 'r4', eligible: 1, extracted_project_id: 'proj4', latest_snapshot_json: JSON.stringify({ isStreaming: false, turns: [] }) },
    { room_id: 'r5', eligible: 0, extracted_project_id: 'proj5' },
  ];
  const mockLedger = {
    listRooms: () => rooms,
    getActivePilotTask: (projectId) => (projectId === 'proj1' ? { room_id: 'r1', task_id: 'p1', status: 'dispatched_executor' } : null),
    getPendingAuditTask: (projectId) => (projectId === 'proj2' ? { room_id: 'r2', task_id: 'a1' } : null),
  };

  const statuses = deriveProjectStatusesFromLedger({
    ledger: mockLedger,
    projectUrlId: 'account:alice',
    userId: 'alice',
  });

  assert.deepEqual(statuses, [
    { userId: 'alice', projectId: 'proj1', roomId: 'r1', status: 'ANTIGRAVITY_RUNNING' },
    { userId: 'alice', projectId: 'proj2', roomId: 'r2', status: 'WAITING_GPT_AUDIT' },
    { userId: 'alice', projectId: 'proj3', roomId: 'r3', status: 'GPT_GENERATING' },
    { userId: 'alice', projectId: 'proj4', roomId: 'r4', status: 'UNKNOWN' },
  ]);
});

test('publishProjectStatus reads Projects!A2:L once, filters A=userId & B=projectId, writes J:L on change and only L when unchanged, never Users!H', async () => {
  const calls = [];
  let currentStatusInSheet = '';
  const mockFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes('Projects!A2:L')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          values: [
            ['alice', 'proj0', '', '', '', '', '', '', '', 'UNKNOWN'],
            ['bob', 'proj1', '', '', '', '', '', '', '', 'UNKNOWN'],
            ['alice', 'proj1', '', '', '', '', '', '', '', currentStatusInSheet],
          ],
        }),
      };
    }
    if (url.includes('Projects!J4:L4')) {
      return { ok: true, status: 200, json: async () => ({ updatedCells: 3 }) };
    }
    if (url.includes('Projects!L4')) {
      return { ok: true, status: 200, json: async () => ({ updatedCells: 1 }) };
    }
    throw new Error('UNEXPECTED_URL: ' + url);
  };

  // Skips without inventing status
  const skipped = await publishProjectStatus({ userId: 'alice', projectId: 'proj1', status: null }, 'tok', mockFetch);
  assert.equal(skipped.skipped, true);
  assert.equal(calls.length, 0);

  // Status changed -> writes Projects!J4:L4
  const resChanged = await publishProjectStatus(
    { userId: 'alice', projectId: 'proj1', status: 'ANTIGRAVITY_RUNNING' },
    'tok',
    mockFetch,
    1700000000000
  );
  assert.equal(resChanged.ok, true);
  assert.equal(resChanged.projectRow, 4);
  assert.equal(resChanged.statusChanged, true);
  assert.equal(calls.some((c) => c.url.includes('Projects!J4:L4') && c.method === 'PUT'), true);
  assert.equal(calls.some((c) => c.url.includes('Users!H')), false);

  // Status unchanged -> writes only Projects!L4
  calls.length = 0;
  currentStatusInSheet = 'ANTIGRAVITY_RUNNING';
  const resUnchanged = await publishProjectStatus(
    { userId: 'alice', projectId: 'proj1', status: 'ANTIGRAVITY_RUNNING' },
    'tok',
    mockFetch,
    1700000060000
  );
  assert.equal(resUnchanged.ok, true);
  assert.equal(resUnchanged.statusChanged, false);
  assert.equal(calls.some((c) => c.url.includes('Projects!L4') && c.method === 'PUT'), true);
  assert.equal(calls.some((c) => c.url.includes('Projects!J4:L4')), false);

  // Missing project throws PROJECT_MISSING_OR_DUPLICATE
  await assert.rejects(
    () => publishProjectStatus({ userId: 'alice', projectId: 'missing', status: 'UNKNOWN' }, 'tok', mockFetch),
    /PROJECT_MISSING_OR_DUPLICATE/
  );
});

test('publishHeartbeat is preserved and writes Users!G', async () => {
  const calls = [];
  const mockFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes('Users!A2:A')) {
      return { ok: true, status: 200, json: async () => ({ values: [['alice']] }) };
    }
    if (url.includes('Users!G2')) {
      return { ok: true, status: 200, json: async () => ({ updatedCells: 1 }) };
    }
    throw new Error('UNEXPECTED_URL: ' + url);
  };

  await publishHeartbeat('alice', 'tok', mockFetch, 1700000000000);
  assert.equal(calls.some((c) => c.url.includes('Users!G2') && c.method === 'PUT'), true);
});

test('runPilotProjectVerification validates account plan files safely and fails unsupported checks with missing_evidence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-account-ver-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');

    const passedRes = await runPilotProjectVerification({
      projectDir: tmpDir,
      approvedPlan: {
        files: ['app.mjs'],
        checks: ['syntax', 'planned_files'],
      },
    });
    assert.equal(passedRes.verificationStatus, 'passed');
    assert.equal(passedRes.verificationOk, true);

    const unsupportedRes = await runPilotProjectVerification({
      projectDir: tmpDir,
      approvedPlan: {
        files: ['app.mjs'],
        checks: ['syntax', 'npm test'],
      },
    });
    assert.equal(unsupportedRes.verificationStatus, 'missing_evidence');
    assert.equal(unsupportedRes.verificationOk, false);

    const unsafeRes = await runPilotProjectVerification({
      projectDir: tmpDir,
      approvedPlan: {
        files: ['../escape.mjs'],
        checks: ['planned_files'],
      },
    });
    assert.equal(unsafeRes.verificationOk, false);
    assert.equal(unsafeRes.accountPlanChecks.plannedFiles[0].reason, 'UNSAFE_PATH_OUTSIDE_PROJECT');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
