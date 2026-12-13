import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildAgyExecutionArgs } from '../host/executor_adapter.mjs';
import {
  bootstrapAgentsFromBase,
  DEFAULT_ACCOUNT_EFFORT,
  DEFAULT_ACCOUNT_MODEL,
  loadAccountSession,
  saveAccountSession,
  verifyOrPersistConversationId,
} from '../host/account_session.mjs';
import { resolveAccountRoomProjectConfig } from '../host/account_dispatch.mjs';
import { ExtensionLedger } from '../host/ledger.mjs';
import { computeDiskExtensionIdentity } from '../host/native_host.mjs';
import { PilotOrchestrator } from '../host/pilot_orchestrator.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildAgyExecutionArgs includes default model, effort, and optional conversationId', () => {
  const { args, effectivePolicy } = buildAgyExecutionArgs({
    promptText: 'hello',
    conversationId: 'conv-123',
  });
  assert.ok(args.includes('--model'));
  assert.equal(args[args.indexOf('--model') + 1], DEFAULT_ACCOUNT_MODEL);
  assert.ok(args.includes('--effort'));
  assert.equal(args[args.indexOf('--effort') + 1], DEFAULT_ACCOUNT_EFFORT);
  assert.ok(args.includes('--conversation'));
  assert.equal(args[args.indexOf('--conversation') + 1], 'conv-123');
  assert.equal(effectivePolicy.model, 'gemini-4-hydrogen-low');
  assert.equal(effectivePolicy.effort, 'low');
  assert.equal(effectivePolicy.conversationId, 'conv-123');
});

test('account_session persists conversationId per user/project/room UUID and refuses silent replacement', () => {
  const projectDir = makeTempDir('bridge-v4-proj-');
  const userId = 'alice';
  const projectId = 'demo-app';
  const roomId = '11111111-2222-4333-8444-555555555555';

  try {
    const initial = loadAccountSession({ projectDir, userId, projectId, roomId });
    assert.equal(initial.exists, false);
    assert.equal(initial.conversationId, null);

    const saved = saveAccountSession({
      projectDir,
      userId,
      projectId,
      roomId,
      conversationId: 'conv-uuid-1',
    });
    assert.equal(saved.conversationId, 'conv-uuid-1');

    const reloaded = loadAccountSession({ projectDir, userId, projectId, roomId });
    assert.equal(reloaded.exists, true);
    assert.equal(reloaded.conversationId, 'conv-uuid-1');

    assert.throws(
      () =>
        saveAccountSession({
          projectDir,
          userId,
          projectId,
          roomId,
          conversationId: 'conv-uuid-2',
        }),
      /CONVERSATION_REPLACEMENT_REFUSED/
    );

    const checkRefused = verifyOrPersistConversationId({
      projectDir,
      userId,
      projectId,
      roomId,
      expectedConversationId: 'conv-uuid-1',
      returnedConversationId: 'conv-uuid-2',
    });
    assert.equal(checkRefused.ok, false);
    assert.equal(checkRefused.status, 'CONVERSATION_REPLACEMENT_REFUSED');
    assert.equal(checkRefused.conversationId, 'conv-uuid-1');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('bootstrapAgentsFromBase copies base_agents safely and preserves existing .agents files', () => {
  const tmpRoot = makeTempDir('bridge-v4-agents-');
  const baseAgentsDir = path.join(tmpRoot, 'base_agents');
  const projectDir = path.join(tmpRoot, 'project');

  try {
    fs.mkdirSync(path.join(baseAgentsDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(baseAgentsDir, 'agent.md'), 'base agent\n', 'utf8');
    fs.writeFileSync(path.join(baseAgentsDir, 'sub', 'helper.md'), 'base helper\n', 'utf8');

    fs.mkdirSync(path.join(projectDir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.agents', 'agent.md'), 'custom local agent\n', 'utf8');

    const res = bootstrapAgentsFromBase({ projectDir, baseAgentsDir });
    assert.equal(res.bootstrapped, true);
    assert.deepEqual(res.preserved, ['agent.md']);
    assert.deepEqual(res.copied, ['sub/helper.md']);
    assert.equal(fs.readFileSync(path.join(projectDir, '.agents', 'agent.md'), 'utf8'), 'custom local agent\n');
    assert.equal(fs.readFileSync(path.join(projectDir, '.agents', 'sub', 'helper.md'), 'utf8'), 'base helper\n');

    const missingRes = bootstrapAgentsFromBase({
      projectDir,
      baseAgentsDir: path.join(tmpRoot, 'nonexistent_base_agents'),
    });
    assert.equal(missingRes.bootstrapped, false);
    assert.equal(missingRes.reason, 'BASE_AGENTS_NOT_FOUND');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveAccountRoomProjectConfig sets default model/effort and account_rooms metadata', () => {
  const projectsRoot = makeTempDir('bridge-v4-root-');
  const roomId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  try {
    const cfg = resolveAccountRoomProjectConfig({
      room: {
        room_id: roomId,
        extracted_project_id: 'my-proj',
        title: 'bob - my-proj',
      },
      allowedRoom: {
        bridgeMode: 'account_rooms',
        userId: 'bob',
        projectsRoot,
        projectUrlId: 'account:bob',
      },
    });
    assert.ok(cfg);
    assert.equal(cfg.bridgeMode, 'account_rooms');
    assert.equal(cfg.chatgptRoomId, roomId);
    assert.equal(cfg.executor.model, DEFAULT_ACCOUNT_MODEL);
    assert.equal(cfg.executor.effort, DEFAULT_ACCOUNT_EFFORT);
  } finally {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  }
});

test('PilotOrchestrator.enqueueDeliveryIfReady targets exact room UUID in account_rooms mode', () => {
  const roomId = '12345678-1234-4123-8123-1234567890ab';
  const projectUrlId = 'account:alice';
  const ledger = new ExtensionLedger(':memory:');

  try {
    const now = new Date().toISOString();
    const roomUrl = `https://chatgpt.com/c/${roomId}`;
    ledger.db
      .prepare(
        `INSERT INTO room_registry (
          project_url_id, room_id, room_url, title, normalized_title,
          extracted_project_id, normalized_project_id, eligibility_status, eligible,
          first_seen_at, last_seen_at, paused
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'eligible', 1, ?, ?, 0)`
      )
      .run(
        projectUrlId,
        roomId,
        roomUrl,
        'alice - proj-1',
        'alice - proj-1',
        'proj-1',
        'proj-1',
        now,
        now
      );

    const diskSummary = computeDiskExtensionIdentity().summary;
    ledger.logEvent("CONTENT_SCRIPT_READY", {runtimeIdentity:diskSummary}, {roomId});

    ledger.db
      .prepare(
        `INSERT INTO transcript_snapshots (
          ts_iso, run_id, action, mode, room_id, url, is_streaming, is_final,
          tab_diagnostics_json, turns_count, composer_empty, composer_char_len, snapshot_json
        ) VALUES (?, ?, 'READ_TRANSCRIPT', 'read', ?, ?, 0, 1, ?, 1, 1, 0, ?)`
      )
      .run(
        now,
        'run-1',
        roomId,
        roomUrl,
        JSON.stringify([{ active: false, windowFocused: false, visibilityState: 'hidden', documentHasFocus: false }]),
        JSON.stringify({ composer: { found: true, empty: true, charLen: 0, focused: false }, turns: [] })
      );

    ledger.db
      .prepare(
        `INSERT INTO pilot_plans (
          plan_id, project_id, room_id, project_url_id, turn_index,
          turn_text_sha256, plan_sha256, goal_text, plan_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'approved', ?, ?)`
      )
      .run('plan-1', 'proj-1', roomId, projectUrlId, 'turn-sha', 'abc123', 'Test Plan', '{}', now, now);

    ledger.db
      .prepare(
        `INSERT INTO pilot_tasks (
          task_id, plan_id, plan_sha256, project_id, room_id, project_url_id,
          run_id, approval_turn_index, approval_text_sha256, executor_kind,
          executor_prompt_sha256, fs_before_json, status, active_lock, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'agy_cli_print', ?, ?, 'executor_completed', 1, ?, ?)`
      )
      .run(
        'task-1',
        'plan-1',
        'abc123',
        'proj-1',
        roomId,
        projectUrlId,
        'run-1',
        'approval-sha',
        'prompt-sha',
        JSON.stringify({ files: {} }),
        now,
        now
      );

    const orchestrator = new PilotOrchestrator({
      ledger,
      allowedRoom: {
        configured: true,
        bridgeMode: 'account_rooms',
        userId: 'alice',
        projectUrlId,
      },
      projectConfig: {
        bridgeMode: 'account_rooms',
        userId: 'alice',
        projectId: 'proj-1',
        projectDir: os.tmpdir(),
        chatgptRoomId: roomId,
        chatgptProjectUrlId: projectUrlId,
      },
      requireStrictBackgroundSend: false,
      idFactory: () => 42,
    });

    const res = orchestrator.enqueueDeliveryIfReady({
      task_id: 'task-1',
      plan_id: 'plan-1',
      run_id: 'run-1',
      executor_result_json: JSON.stringify({ ok: true, response: 'done' }),
      fs_before_json: JSON.stringify({ files: {} }),
      fs_after_json: JSON.stringify({ files: {} }),
    });

    assert.equal(res.enqueued, true);
    const queuedCmd = ledger.getCommand(res.cmdId);
    assert.ok(queuedCmd);
    assert.equal(queuedCmd.status, 'queued');
    assert.equal(queuedCmd.target_room_id, roomId);
    const activeCommands = ledger.db.prepare("SELECT * FROM pending_commands WHERE target_room_id = ?").all(roomId);
    assert.equal(activeCommands.length, 1);
    assert.equal(activeCommands[0].target_room_id, roomId);
    const updatedTask = ledger.getPilotTask('task-1');
    assert.equal(updatedTask.status, 'result_queued_to_room');
    assert.equal(updatedTask.delivery_cmd_id, res.cmdId);
  } finally {
    ledger.close();
  }
});
