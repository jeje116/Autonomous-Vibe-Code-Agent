import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExtensionLedger } from '../host/ledger.mjs';
import { filterSnapshotAfterBaseline } from '../host/gpt_worker.mjs';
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
