import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyRoomTitle,
  isForbiddenRoomId,
  isValidProjectUrlId,
  isValidUuid,
  parseChatGptProjectUrl,
  parseChatGptRoomUrl,
} from '../extension/sw_core.mjs';

export function nowIsoLocal() {
  const d = new Date();
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${hh}:${mm}`
  );
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function normalizeText(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .trim();
}

export const ACTION_TO_MODE = Object.freeze({
  READ_TRANSCRIPT: 'read',
  SEND_ONCE_WITH_RECONCILE: 'send',
  DISCOVER_PROJECT_ROOMS: 'discover',
});

export function resolveActionMode(action, providedMode = null) {
  if (!Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, action)) {
    throw new Error(`UNKNOWN_HOST_ACTION: ${action}`);
  }
  const expectedMode = ACTION_TO_MODE[action];
  if (providedMode !== null && providedMode !== undefined && providedMode !== expectedMode) {
    throw new Error(`ACTION_MODE_MISMATCH: action=${action} providedMode=${providedMode} expected=${expectedMode}`);
  }
  return expectedMode;
}

export function classifyStopCategory(reason) {
  const r = String(reason || '');
  if (/DUPLICATE_|DISTURBANCE_|EMERGENCY|AMBIGUOUS_SEND_HALT|TAMPER|USER_EXPLICIT_STOP|OPERATOR_STOP/i.test(r)) {
    return 'emergency';
  }
  if (
    /USER_ACTIVATED_|USER_TYPING_|USER_FOCUSED_|USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|USER_ACTIVITY_SIGNAL|STOP_USER_ACTIVE_|STOP_TAB_VISIBLE_|DEFER_|ABORT_FOREIGN_DRAFT|TRANSPORT_TAB_NOT_FOUND/i.test(
      r
    )
  ) {
    return 'user_interaction';
  }
  return 'other';
}

function isRegistryScope(id) {
  return isValidProjectUrlId(id) || /^account:[^\s:]+$/u.test(String(id));
}

function accountRoomIdentity(raw, userId) {
  if (typeof userId !== 'string' || !userId.trim()) return null;
  let u;
  try { u=new URL(raw); } catch { return null; }
  if (u.origin !== 'https://chatgpt.com' || u.hash || u.username || u.password) return null;
  const m=u.pathname.match(/^\/(?:g\/g-p-[a-f0-9]{32}(?:-[^/]+)?\/)?c\/([^/]+)\/?$/i);
  if (!m || !isValidUuid(m[1])) return null;
  return {valid:true,roomId:m[1].toLowerCase(),projectUrlId:'account:'+userId.trim().toLowerCase(),url:u.origin+u.pathname};
}

export class ExtensionLedger {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this._init();
  }

  getAccountRoomBaseline({ projectUrlId, roomId }) {
    const cleanProjectUrlId = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoomId = String(roomId || '').trim().toLowerCase();
    if (!cleanProjectUrlId || !cleanRoomId) return null;
    return (
      this.db
        .prepare(
          'SELECT * FROM account_room_baselines WHERE project_url_id = ? AND room_id = ?'
        )
        .get(cleanProjectUrlId, cleanRoomId) || null
    );
  }

  ensureAccountRoomBaseline({ projectUrlId, roomId, snapshot = null }) {
    const cleanProjectUrlId = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoomId = String(roomId || '').trim().toLowerCase();
    if (!cleanProjectUrlId || !cleanRoomId) {
      throw new Error('ACCOUNT_ROOM_BASELINE_KEYS_REQUIRED');
    }
    const existing = this.getAccountRoomBaseline({
      projectUrlId: cleanProjectUrlId,
      roomId: cleanRoomId,
    });
    if (existing) {
      return { inserted: false, baseline: existing };
    }
    const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
    const baselineTurnCount = turns.length;
    let baselineMaxTurnIndex = -1;
    for (let i = 0; i < turns.length; i += 1) {
      const idx = Number.isInteger(turns[i]?.turnIndex) ? turns[i].turnIndex : i;
      if (idx > baselineMaxTurnIndex) baselineMaxTurnIndex = idx;
    }
    const baselineSnapshotSha256 = sha256(JSON.stringify(turns));
    const enrolledAt = nowIsoLocal();
    this.db
      .prepare(
        `INSERT INTO account_room_baselines (
          project_url_id, room_id, baseline_turn_count, baseline_max_turn_index, baseline_snapshot_sha256, enrolled_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        cleanProjectUrlId,
        cleanRoomId,
        baselineTurnCount,
        baselineMaxTurnIndex,
        baselineSnapshotSha256,
        enrolledAt
      );
    const baseline = this.getAccountRoomBaseline({
      projectUrlId: cleanProjectUrlId,
      roomId: cleanRoomId,
    });
    this.logEvent(
      'ACCOUNT_ROOM_BASELINE_ENROLLED',
      {
        projectUrlId: cleanProjectUrlId,
        roomId: cleanRoomId,
        baselineTurnCount,
        baselineMaxTurnIndex,
        baselineSnapshotSha256,
      },
      { roomId: cleanRoomId }
    );
    return { inserted: true, baseline };
  }

  _init() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS transport_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        stopped INTEGER NOT NULL DEFAULT 0,
        stop_reason TEXT,
        stopped_at TEXT,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO transport_state (id, stopped, stop_reason, stopped_at, updated_at)
      VALUES (1, 0, NULL, NULL, '${nowIsoLocal()}');

      CREATE TABLE IF NOT EXISTS turns_seen (
        room_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        message_id TEXT,
        text_sha256 TEXT NOT NULL,
        char_len INTEGER NOT NULL,
        text_preview TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY (room_id, turn_index)
      );

      CREATE TABLE IF NOT EXISTS outgoing_sends (
        idempotency_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        payload_sha256 TEXT NOT NULL,
        provenance_tag TEXT NOT NULL,
        marker TEXT NOT NULL,
        idempotency_tag TEXT NOT NULL,
        status TEXT NOT NULL,
        certainty TEXT NOT NULL,
        actual_dom_role TEXT NOT NULL DEFAULT 'user',
        human_approval INTEGER NOT NULL DEFAULT 0 CHECK (human_approval = 0),
        pre_send_turns_count INTEGER NOT NULL DEFAULT 0,
        populate_method TEXT,
        confirmed_turn_index INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        error_msg TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_ext_outgoing_unique_step
        ON outgoing_sends (run_id, room_id, kind, turn_seq)
        WHERE status != 'aborted_unsent';

      CREATE TABLE IF NOT EXISTS stop_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_iso TEXT NOT NULL,
        reason TEXT NOT NULL,
        tab_id INTEGER,
        url TEXT,
        detail_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS focus_measurements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_iso TEXT NOT NULL,
        run_id TEXT,
        op_name TEXT NOT NULL,
        fg_changed_ever INTEGER NOT NULL,
        worker_fg_stolen_count INTEGER NOT NULL,
        clipboard_changed_ever INTEGER NOT NULL,
        typing_intact INTEGER,
        summary_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_iso TEXT NOT NULL,
        run_id TEXT,
        room_id TEXT,
        event_type TEXT NOT NULL,
        detail_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_commands (
        cmd_id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        mode TEXT,
        target_project_url_id TEXT,
        target_room_id TEXT,
        run_id TEXT NOT NULL,
        kind TEXT,
        turn_seq INTEGER,
        payload_text TEXT,
        marker TEXT,
        idempotency_tag TEXT,
        allow_dom_focus_fallback INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        result_json TEXT,
        runtime_identity_json TEXT,
        disk_identity_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_registry (
        project_url_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        room_url TEXT NOT NULL,
        title TEXT NOT NULL,
        normalized_title TEXT NOT NULL,
        extracted_project_id TEXT,
        normalized_project_id TEXT,
        eligibility_status TEXT NOT NULL,
        eligible INTEGER NOT NULL DEFAULT 0,
        conflict_reason TEXT,
        discovery_source TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_discovery_run_id TEXT,
        last_read_at TEXT,
        last_snapshot_id INTEGER,
        last_error TEXT,
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        pause_category TEXT,
        paused_at TEXT,
        pause_detail_json TEXT,
        PRIMARY KEY (project_url_id, room_id)
      );

      CREATE TABLE IF NOT EXISTS discovery_runs (
        discovery_run_id TEXT PRIMARY KEY,
        project_url_id TEXT NOT NULL,
        project_index_url TEXT,
        anchor_source TEXT,
        completeness TEXT NOT NULL,
        pagination_end_proven INTEGER NOT NULL DEFAULT 0,
        incomplete_reasons_json TEXT NOT NULL,
        rooms_discovered_count INTEGER NOT NULL DEFAULT 0,
        eligible_count INTEGER NOT NULL DEFAULT 0,
        excluded_done_count INTEGER NOT NULL DEFAULT 0,
        excluded_forbidden_count INTEGER NOT NULL DEFAULT 0,
        conflict_count INTEGER NOT NULL DEFAULT 0,
        raw_evidence_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS account_room_baselines (
        project_url_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        baseline_turn_count INTEGER NOT NULL DEFAULT 0,
        baseline_max_turn_index INTEGER NOT NULL DEFAULT -1,
        baseline_snapshot_sha256 TEXT,
        enrolled_at TEXT NOT NULL,
        PRIMARY KEY (project_url_id, room_id)
      );

      CREATE TABLE IF NOT EXISTS project_discovery_state (
        project_url_id TEXT PRIMARY KEY,
        project_index_url TEXT,
        anchor_source TEXT,
        last_discovery_run_id TEXT,
        last_completeness TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transcript_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_iso TEXT NOT NULL,
        run_id TEXT,
        cmd_id TEXT,
        action TEXT,
        mode TEXT,
        room_id TEXT NOT NULL,
        url TEXT NOT NULL,
        document_title TEXT,
        is_streaming INTEGER NOT NULL,
        is_final INTEGER NOT NULL DEFAULT 1,
        completeness_status TEXT,
        diagnosis_category TEXT,
        incomplete_reasons_json TEXT,
        tab_diagnostics_json TEXT,
        dom_diagnostics_json TEXT,
        runtime_identity_json TEXT,
        disk_identity_json TEXT,
        turns_count INTEGER NOT NULL,
        composer_empty INTEGER NOT NULL,
        composer_char_len INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pilot_plans (
        plan_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        project_url_id TEXT NOT NULL,
        run_id TEXT,
        turn_index INTEGER NOT NULL,
        message_id TEXT,
        turn_text_sha256 TEXT NOT NULL,
        plan_sha256 TEXT NOT NULL,
        goal_text TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        parent_task_id TEXT,
        parent_plan_id TEXT,
        root_plan_id TEXT,
        revision_scope TEXT,
        scope_decision TEXT,
        scope_reasons_json TEXT,
        status TEXT NOT NULL DEFAULT 'registered',
        approved_by_turn_index INTEGER,
        approved_by_sha256 TEXT,
        approved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pilot_plans_unique_turn_digest
        ON pilot_plans (room_id, turn_text_sha256, plan_sha256);

      CREATE TABLE IF NOT EXISTS pilot_tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        project_url_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        plan_sha256 TEXT NOT NULL,
        parent_task_id TEXT,
        parent_plan_id TEXT,
        root_plan_id TEXT,
        root_approval_text_sha256 TEXT,
        cycle_seq INTEGER NOT NULL DEFAULT 1,
        approval_turn_index INTEGER NOT NULL,
        approval_text_sha256 TEXT NOT NULL,
        authorization_source TEXT NOT NULL DEFAULT 'explicit_human_approval',
        source_audit_turn_index INTEGER,
        source_audit_text_sha256 TEXT,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        active_lock INTEGER NOT NULL DEFAULT 1 CHECK (active_lock IN (0, 1)),
        executor_kind TEXT NOT NULL,
        executor_conversation_id TEXT,
        executor_prompt_sha256 TEXT,
        executor_edit_status TEXT,
        executor_result_json TEXT,
        executor_error TEXT,
        verification_status TEXT,
        verification_ok INTEGER,
        verification_result_json TEXT,
        verified_at TEXT,
        fs_before_json TEXT,
        fs_after_json TEXT,
        delivery_cmd_id TEXT,
        delivery_idempotency_key TEXT,
        delivery_status TEXT,
        delivery_confirmed_turn_index INTEGER,
        audit_verdict TEXT,
        audit_turn_index INTEGER,
        audit_text_sha256 TEXT,
        audit_json TEXT,
        audited_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pilot_one_active_task_per_project
        ON pilot_tasks (project_id)
        WHERE active_lock = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pilot_one_task_per_plan
        ON pilot_tasks (project_id, plan_id);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pilot_one_child_per_parent_task
        ON pilot_tasks (project_id, parent_task_id)
        WHERE parent_task_id IS NOT NULL;
    `);

    // Non-destructive additive migrations to preserve existing SQLite rows
    this._ensureColumn('transport_state', 'stop_category', 'TEXT');
    this._ensureColumn('transport_state', 'paused', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('transport_state', 'pause_reason', 'TEXT');
    this._ensureColumn('transport_state', 'pause_category', 'TEXT');
    this._ensureColumn('transport_state', 'paused_at', 'TEXT');
    this._ensureColumn('transport_state', 'pause_detail_json', 'TEXT');
    this._ensureColumn('stop_events', 'stop_category', 'TEXT');
    this._ensureColumn('pending_commands', 'mode', 'TEXT');
    this._ensureColumn('pending_commands', 'target_project_url_id', 'TEXT');
    this._ensureColumn('pending_commands', 'target_room_id', 'TEXT');
    this._ensureColumn('pending_commands', 'runtime_identity_json', 'TEXT');
    this._ensureColumn('pending_commands', 'disk_identity_json', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'cmd_id', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'action', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'mode', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'is_final', 'INTEGER NOT NULL DEFAULT 1');
    this._ensureColumn('transcript_snapshots', 'completeness_status', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'diagnosis_category', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'incomplete_reasons_json', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'tab_diagnostics_json', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'dom_diagnostics_json', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'runtime_identity_json', 'TEXT');
    this._ensureColumn('transcript_snapshots', 'disk_identity_json', 'TEXT');
    this._ensureColumn('pilot_plans', 'parent_task_id', 'TEXT');
    this._ensureColumn('pilot_plans', 'parent_plan_id', 'TEXT');
    this._ensureColumn('pilot_plans', 'root_plan_id', 'TEXT');
    this._ensureColumn('pilot_plans', 'revision_scope', 'TEXT');
    this._ensureColumn('pilot_plans', 'scope_decision', 'TEXT');
    this._ensureColumn('pilot_plans', 'scope_reasons_json', 'TEXT');
    this._ensureColumn('pilot_tasks', 'parent_task_id', 'TEXT');
    this._ensureColumn('pilot_tasks', 'parent_plan_id', 'TEXT');
    this._ensureColumn('pilot_tasks', 'root_plan_id', 'TEXT');
    this._ensureColumn('pilot_tasks', 'root_approval_text_sha256', 'TEXT');
    this._ensureColumn('pilot_tasks', 'cycle_seq', 'INTEGER NOT NULL DEFAULT 1');
    this._ensureColumn('pilot_tasks', 'authorization_source', "TEXT NOT NULL DEFAULT 'explicit_human_approval'");
    this._ensureColumn('pilot_tasks', 'source_audit_turn_index', 'INTEGER');
    this._ensureColumn('pilot_tasks', 'source_audit_text_sha256', 'TEXT');
    this._ensureColumn('pilot_tasks', 'executor_edit_status', 'TEXT');
    this._ensureColumn('pilot_tasks', 'verification_status', 'TEXT');
    this._ensureColumn('pilot_tasks', 'verification_ok', 'INTEGER');
    this._ensureColumn('pilot_tasks', 'verification_result_json', 'TEXT');
    this._ensureColumn('pilot_tasks', 'verified_at', 'TEXT');
    this._ensureColumn('pilot_tasks', 'delivery_confirmed_turn_index', 'INTEGER');
    this._ensureColumn('pilot_tasks', 'audit_verdict', 'TEXT');
    this._ensureColumn('pilot_tasks', 'audit_turn_index', 'INTEGER');
    this._ensureColumn('pilot_tasks', 'audit_text_sha256', 'TEXT');
    this._ensureColumn('pilot_tasks', 'audit_json', 'TEXT');
    this._ensureColumn('pilot_tasks', 'audited_at', 'TEXT');
  }

  _ensureColumn(table, column, colDef) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
    if (!cols.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${colDef};`);
    }
  }

  close() {
    this.db.close();
  }

  getTransportState() {
    return this.db.prepare('SELECT * FROM transport_state WHERE id = 1').get();
  }

  latchStop(reason, { tabId = null, url = '', detail = {}, stopCategory = null } = {}) {
    const now = nowIsoLocal();
    const category = stopCategory || classifyStopCategory(reason);
    this.db.prepare(`
      UPDATE transport_state
      SET stopped = 1, stop_reason = ?, stop_category = ?, stopped_at = ?, updated_at = ?
      WHERE id = 1
    `).run(reason, category, now, now);
    this.db.prepare(`
      INSERT INTO stop_events (ts_iso, reason, stop_category, tab_id, url, detail_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(now, reason, category, tabId, url, JSON.stringify(detail));
    this.logEvent('TRANSPORT_STOP_LATCHED', { reason, stopCategory: category, tabId, url, detail });
    return this.getTransportState();
  }

  clearStop(operatorNote = 'manual_clear', { acknowledgeEmergency = false } = {}) {
    const prev = this.getTransportState();
    const prevCategory = prev?.stop_category || classifyStopCategory(prev?.stop_reason);
    if (Number(prev?.stopped) === 1 && prevCategory === 'emergency' && acknowledgeEmergency !== true) {
      this.logEvent('TRANSPORT_EMERGENCY_CLEAR_REFUSED', {
        operatorNote,
        stopReason: prev?.stop_reason || null,
        stopCategory: prevCategory,
      });
      throw new Error(
        `EMERGENCY_STOP_REQUIRES_EXPLICIT_ACKNOWLEDGEMENT: reason=${prev?.stop_reason || 'unknown'}`
      );
    }
    const now = nowIsoLocal();
    this.db.prepare(`
      UPDATE transport_state
      SET stopped = 0, stop_reason = NULL, stop_category = NULL, stopped_at = NULL,
          paused = 0, pause_reason = NULL, pause_category = NULL, paused_at = NULL, pause_detail_json = NULL,
          updated_at = ?
      WHERE id = 1
    `).run(now);
    this.logEvent('TRANSPORT_STOP_CLEARED', {
      operatorNote,
      clearedCategory: prevCategory || null,
      clearedReason: prev?.stop_reason || null,
      acknowledgeEmergency: Boolean(acknowledgeEmergency),
    });
    return this.getTransportState();
  }

  recordRecoverablePause(reason, { tabId = null, url = '', detail = {}, pauseCategory = null } = {}) {
    const now = nowIsoLocal();
    const cleanReason = String(reason || 'RECOVERABLE_PAUSE');
    const category = pauseCategory || classifyStopCategory(cleanReason) || 'user_interaction';
    const detailObj = {
      ...(detail && typeof detail === 'object' ? detail : {}),
      tabId: tabId ?? null,
      url: String(url || ''),
    };
    this.db.prepare(`
      UPDATE transport_state
      SET paused = 1,
          pause_reason = ?,
          pause_category = ?,
          paused_at = ?,
          pause_detail_json = ?,
          updated_at = ?
      WHERE id = 1
    `).run(cleanReason, category, now, JSON.stringify(detailObj), now);
    this.logEvent('TRANSPORT_PAUSE_RECORDED', {
      reason: cleanReason,
      pauseCategory: category,
      tabId,
      url: String(url || ''),
      detail: detailObj,
    });
    return this.getTransportState();
  }

  clearRecoverablePause(reason = 'conditions_safe', { detail = {} } = {}) {
    const prev = this.getTransportState();
    if (!prev || Number(prev.paused) !== 1) {
      return prev;
    }
    const now = nowIsoLocal();
    this.db.prepare(`
      UPDATE transport_state
      SET paused = 0,
          pause_reason = NULL,
          pause_category = NULL,
          paused_at = NULL,
          pause_detail_json = NULL,
          updated_at = ?
      WHERE id = 1
    `).run(now);
    this.logEvent('TRANSPORT_PAUSE_CLEARED', {
      clearReason: String(reason || 'conditions_safe'),
      clearedPauseReason: prev.pause_reason || null,
      clearedPauseCategory: prev.pause_category || null,
      detail,
    });
    return this.getTransportState();
  }

  getRoom(projectUrlId, roomId) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    if (!cleanProj || !cleanRoom) return null;
    return (
      this.db
        .prepare('SELECT * FROM room_registry WHERE project_url_id = ? AND room_id = ?')
        .get(cleanProj, cleanRoom) || null
    );
  }

  getRoomById(roomId) {
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    if (!cleanRoom) return null;
    return (
      this.db
        .prepare('SELECT * FROM room_registry WHERE room_id = ? ORDER BY last_seen_at DESC LIMIT 1')
        .get(cleanRoom) || null
    );
  }

  listRooms({ projectUrlId = null, onlyEligible = false } = {}) {
    const cleanProj = projectUrlId ? String(projectUrlId).trim().toLowerCase() : null;
    if (cleanProj && onlyEligible) {
      return this.db
        .prepare('SELECT * FROM room_registry WHERE project_url_id = ? AND eligible = 1 ORDER BY first_seen_at ASC, room_id ASC')
        .all(cleanProj);
    }
    if (cleanProj) {
      return this.db
        .prepare('SELECT * FROM room_registry WHERE project_url_id = ? ORDER BY first_seen_at ASC, room_id ASC')
        .all(cleanProj);
    }
    if (onlyEligible) {
      return this.db
        .prepare('SELECT * FROM room_registry WHERE eligible = 1 ORDER BY first_seen_at ASC, room_id ASC')
        .all();
    }
    return this.db.prepare('SELECT * FROM room_registry ORDER BY first_seen_at ASC, room_id ASC').all();
  }

  getProjectDiscoveryState(projectUrlId) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    if (!cleanProj) return null;
    return this.db.prepare('SELECT * FROM project_discovery_state WHERE project_url_id = ?').get(cleanProj) || null;
  }

  setProjectIndexUrl(projectUrlId, projectIndexUrl, anchorSource = 'operator_configured') {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    if (!isValidProjectUrlId(cleanProj)) {
      throw new Error(`INVALID_PROJECT_URL_ID: ${projectUrlId}`);
    }
    const parsed = parseChatGptProjectUrl(projectIndexUrl);
    if (!parsed.valid || parsed.projectUrlId !== cleanProj) {
      throw new Error(`INVALID_OR_MISMATCHED_PROJECT_INDEX_URL: ${projectIndexUrl}`);
    }
    const now = nowIsoLocal();
    this.db.prepare(`
      INSERT INTO project_discovery_state (project_url_id, project_index_url, anchor_source, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_url_id) DO UPDATE SET
        project_index_url = excluded.project_index_url,
        anchor_source = excluded.anchor_source,
        updated_at = excluded.updated_at
    `).run(cleanProj, parsed.url, String(anchorSource || 'operator_configured'), now);
    this.logEvent('PROJECT_INDEX_URL_SET', { projectUrlId: cleanProj, projectIndexUrl: parsed.url, anchorSource });
    return this.getProjectDiscoveryState(cleanProj);
  }

  updateRoomReadStats(projectUrlId, roomId, { snapshotId = null, lastError = null } = {}) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    if (!cleanProj || !cleanRoom) return;
    this.db.prepare(`
      UPDATE room_registry
      SET last_read_at = ?,
          last_snapshot_id = COALESCE(?, last_snapshot_id),
          last_error = ?
      WHERE project_url_id = ? AND room_id = ?
    `).run(nowIsoLocal(), snapshotId, lastError ? String(lastError) : null, cleanProj, cleanRoom);
  }

  getLatestDiscoveryRun(projectUrlId = null) {
    const cleanProj = projectUrlId ? String(projectUrlId).trim().toLowerCase() : null;
    if (cleanProj) {
      return (
        this.db
          .prepare('SELECT * FROM discovery_runs WHERE project_url_id = ? ORDER BY finished_at DESC LIMIT 1')
          .get(cleanProj) || null
      );
    }
    return this.db.prepare('SELECT * FROM discovery_runs ORDER BY finished_at DESC LIMIT 1').get() || null;
  }

  recordRoomRecoverablePause(projectUrlId, roomId, reason, { tabId = null, url = '', detail = {}, pauseCategory = null } = {}) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    const now = nowIsoLocal();
    const cleanReason = String(reason || 'RECOVERABLE_PAUSE');
    const category = pauseCategory || classifyStopCategory(cleanReason) || 'user_interaction';
    const detailObj = {
      ...(detail && typeof detail === 'object' ? detail : {}),
      tabId: tabId ?? null,
      url: String(url || ''),
      roomId: cleanRoom || null,
    };
    const existing = this.getRoom(cleanProj, cleanRoom);
    if (existing) {
      this.db.prepare(`
        UPDATE room_registry
        SET paused = 1,
            pause_reason = ?,
            pause_category = ?,
            paused_at = ?,
            pause_detail_json = ?
        WHERE project_url_id = ? AND room_id = ?
      `).run(cleanReason, category, now, JSON.stringify(detailObj), cleanProj, cleanRoom);
    }
    this.logEvent(
      'ROOM_PAUSE_RECORDED',
      {
        projectUrlId: cleanProj,
        roomId: cleanRoom,
        reason: cleanReason,
        pauseCategory: category,
        tabId,
        url: String(url || ''),
        roomRegistered: Boolean(existing),
        detail: detailObj,
      },
      { roomId: cleanRoom || null }
    );
    return this.getRoom(cleanProj, cleanRoom);
  }

  clearRoomRecoverablePause(projectUrlId, roomId, reason = 'conditions_safe', { detail = {} } = {}) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    const existing = this.getRoom(cleanProj, cleanRoom);
    if (!existing || Number(existing.paused) !== 1) {
      return existing;
    }
    this.db.prepare(`
      UPDATE room_registry
      SET paused = 0,
          pause_reason = NULL,
          pause_category = NULL,
          paused_at = NULL,
          pause_detail_json = NULL
      WHERE project_url_id = ? AND room_id = ?
    `).run(cleanProj, cleanRoom);
    this.logEvent(
      'ROOM_PAUSE_CLEARED',
      {
        projectUrlId: cleanProj,
        roomId: cleanRoom,
        clearReason: String(reason || 'conditions_safe'),
        clearedPauseReason: existing.pause_reason || null,
        clearedPauseCategory: existing.pause_category || null,
        detail,
      },
      { roomId: cleanRoom }
    );
    return this.getRoom(cleanProj, cleanRoom);
  }

  reconcileDiscoveredRooms({
    discoveryRunId,
    projectUrlId,
    projectIndexUrl = null,
    anchorSource = null,
    completeness = 'partial',
    paginationEndProven = false,
    incompleteReasons = [],
    discoveredRooms = [],
    rawEvidence = null,
    allowedRoom = null,
  }) {
    const cleanProj = String(projectUrlId || '').trim().toLowerCase();
    const accountMode = allowedRoom?.bridgeMode === 'account_rooms';
    const accountUser = String(allowedRoom?.userId || '').trim();
    if (accountMode ? !accountUser || cleanProj !== 'account:' + accountUser.toLowerCase() : !isValidProjectUrlId(cleanProj)) {
      throw new Error('INVALID_PROJECT_URL_ID: ' + cleanProj);
    }
    const cleanRunId = String(discoveryRunId || `disc_${Date.now()}`).trim();
    const cleanCompleteness = completeness === 'complete' && paginationEndProven === true ? 'complete' : 'partial';
    const endProven = cleanCompleteness === 'complete' && paginationEndProven === true;
    const prefix = accountMode ? accountUser + ' - ' : allowedRoom?.roomTitlePrefix || 'JMA - ';
    const excludeSuffix = allowedRoom?.excludeTitleSuffix || '- DONE';

    let validIndexUrl = null;
    if (projectIndexUrl) {
      const pIdx = parseChatGptProjectUrl(projectIndexUrl);
      if (pIdx.valid && pIdx.projectUrlId === cleanProj) {
        validIndexUrl = pIdx.url;
      }
    }

    return this._runInTx(() => {
      const now = nowIsoLocal();
      const seenIds = new Set();
      const enrolledNow = [];
      const updatedNow = [];
      const excludedDoneNow = [];
      const excludedForbiddenNow = [];

      for (const item of discoveredRooms || []) {
        if (!item || typeof item !== 'object') continue;
        const parsedRoom = accountMode ? accountRoomIdentity(item.roomUrl, accountUser) : parseChatGptRoomUrl(item.roomUrl || '');
        if (accountMode && !parsedRoom) continue;
        const cleanRoomId = String(item.roomId || parsedRoom.roomId || '').trim().toLowerCase();
        if (!isValidUuid(cleanRoomId)) continue;
        if (parsedRoom.valid) {
          if (parsedRoom.projectUrlId !== cleanProj || parsedRoom.roomId !== cleanRoomId) continue;
        }
        const roomUrl = parsedRoom.valid
          ? parsedRoom.url
          : `https://chatgpt.com/g/${cleanProj}/c/${cleanRoomId}`;

        seenIds.add(cleanRoomId);
        const existing = this.getRoom(cleanProj, cleanRoomId);
        const titleRaw = String(item.title || '').replace(/\s+/g, ' ').trim();
        const effectiveTitle = titleRaw || existing?.title || '';
        const source = String(item.source || 'dom');

        let eligibilityStatus;
        let eligibleFlag = 0;
        let conflictReason = null;
        let normalizedTitle = effectiveTitle.toLowerCase();
        let extractedProjectId = null;
        let normalizedProjectId = null;

        if (isForbiddenRoomId(cleanRoomId, allowedRoom)) {
          eligibilityStatus = 'excluded_forbidden';
          conflictReason = 'FORBIDDEN_V3_ROOM';
          excludedForbiddenNow.push(cleanRoomId);
        } else {
          const titleEval = classifyRoomTitle(effectiveTitle, { prefix, excludeSuffix });
          normalizedTitle = titleEval.normalizedTitle;
          extractedProjectId = titleEval.extractedProjectId;
          normalizedProjectId = titleEval.normalizedProjectId;
          eligibilityStatus = titleEval.status;
          eligibleFlag = titleEval.eligible ? 1 : 0;
          if (eligibilityStatus === 'excluded_done') {
            excludedDoneNow.push(cleanRoomId);
          }
        }

        if (!existing) {
          this.db.prepare(`
            INSERT INTO room_registry (
              project_url_id, room_id, room_url, title, normalized_title,
              extracted_project_id, normalized_project_id, eligibility_status, eligible,
              conflict_reason, discovery_source, first_seen_at, last_seen_at, last_discovery_run_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cleanProj,
            cleanRoomId,
            roomUrl,
            effectiveTitle,
            normalizedTitle,
            extractedProjectId,
            normalizedProjectId,
            eligibilityStatus,
            eligibleFlag,
            conflictReason,
            source,
            now,
            now,
            cleanRunId
          );
          enrolledNow.push({ roomId: cleanRoomId, title: effectiveTitle, eligibilityStatus });
          this.logEvent(
            'ROOM_DISCOVERED_ENROLLED',
            { projectUrlId: cleanProj, roomId: cleanRoomId, title: effectiveTitle, eligibilityStatus, source },
            { runId: cleanRunId, roomId: cleanRoomId }
          );
        } else {
          this.db.prepare(`
            UPDATE room_registry
            SET room_url = ?,
                title = ?,
                normalized_title = ?,
                extracted_project_id = ?,
                normalized_project_id = ?,
                eligibility_status = ?,
                eligible = ?,
                conflict_reason = ?,
                discovery_source = ?,
                last_seen_at = ?,
                last_discovery_run_id = ?
            WHERE project_url_id = ? AND room_id = ?
          `).run(
            roomUrl,
            effectiveTitle,
            normalizedTitle,
            extractedProjectId,
            normalizedProjectId,
            eligibilityStatus,
            eligibleFlag,
            conflictReason,
            source,
            now,
            cleanRunId,
            cleanProj,
            cleanRoomId
          );
          updatedNow.push({ roomId: cleanRoomId, title: effectiveTitle, prevStatus: existing.eligibility_status, eligibilityStatus });
          if (existing.eligibility_status !== eligibilityStatus && eligibilityStatus === 'excluded_done') {
            this.logEvent(
              'ROOM_EXCLUDED_DONE',
              { projectUrlId: cleanProj, roomId: cleanRoomId, title: effectiveTitle },
              { runId: cleanRunId, roomId: cleanRoomId }
            );
          }
        }
      }

      // If scan proved complete pagination end, mark unseen non-forbidden rooms as missing_from_complete_scan
      if (endProven) {
        const allPrev = this.listRooms({ projectUrlId: cleanProj });
        for (const r of allPrev) {
          if (seenIds.has(r.room_id)) continue;
          if (r.eligibility_status === 'excluded_forbidden') continue;
          this.db.prepare(`
            UPDATE room_registry
            SET eligibility_status = 'missing_from_complete_scan',
                eligible = 0,
                conflict_reason = NULL,
                last_discovery_run_id = ?
            WHERE project_url_id = ? AND room_id = ?
          `).run(cleanRunId, cleanProj, r.room_id);
        }
      }

      // Enforce duplicate active title conflict across ALL active/candidate JMA rooms in the project
      const allNow = this.listRooms({ projectUrlId: cleanProj });
      const activeByKey = new Map();
      for (const r of allNow) {
        if (r.eligibility_status === 'eligible' || r.eligibility_status === 'conflict_duplicate_title') {
          const key = r.normalized_project_id || r.normalized_title;
          if (!key) continue;
          if (!activeByKey.has(key)) activeByKey.set(key, []);
          activeByKey.get(key).push(r);
        }
      }

      const duplicateConflicts = [];
      for (const [titleKey, group] of activeByKey.entries()) {
        if (group.length > 1) {
          for (const r of group) {
            if (r.eligibility_status !== 'conflict_duplicate_title' || Number(r.eligible) !== 0) {
              this.db.prepare(`
                UPDATE room_registry
                SET eligibility_status = 'conflict_duplicate_title',
                    eligible = 0,
                    conflict_reason = 'DUPLICATE_ACTIVE_ROOM_TITLE'
                WHERE project_url_id = ? AND room_id = ?
              `).run(cleanProj, r.room_id);
            }
            duplicateConflicts.push({ roomId: r.room_id, title: r.title, titleKey });
          }
          this.logEvent(
            'ROOM_DUPLICATE_TITLE_CONFLICT',
            { projectUrlId: cleanProj, titleKey, roomIds: group.map((x) => x.room_id), titles: group.map((x) => x.title) },
            { runId: cleanRunId }
          );
        } else if (group.length === 1) {
          const solo = group[0];
          // Only auto-clear conflict when a complete scan proves the duplicate is gone, or when it wasn't previously conflicted
          const shouldBeEligible =
            solo.eligibility_status === 'eligible' || (solo.eligibility_status === 'conflict_duplicate_title' && endProven);
          if (shouldBeEligible && (solo.eligibility_status !== 'eligible' || Number(solo.eligible) !== 1)) {
            this.db.prepare(`
              UPDATE room_registry
              SET eligibility_status = 'eligible',
                  eligible = 1,
                  conflict_reason = NULL
              WHERE project_url_id = ? AND room_id = ?
            `).run(cleanProj, solo.room_id);
          }
        }
      }

      const finalRooms = this.listRooms({ projectUrlId: cleanProj });
      const eligibleCount = finalRooms.filter((r) => Number(r.eligible) === 1).length;
      const doneCount = finalRooms.filter((r) => r.eligibility_status === 'excluded_done').length;
      const forbiddenCount = finalRooms.filter((r) => r.eligibility_status === 'excluded_forbidden').length;
      const conflictCount = finalRooms.filter((r) => r.eligibility_status === 'conflict_duplicate_title').length;

      this.db.prepare(`
        INSERT OR REPLACE INTO discovery_runs (
          discovery_run_id, project_url_id, project_index_url, anchor_source,
          completeness, pagination_end_proven, incomplete_reasons_json,
          rooms_discovered_count, eligible_count, excluded_done_count,
          excluded_forbidden_count, conflict_count, raw_evidence_json,
          started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanRunId,
        cleanProj,
        validIndexUrl,
        anchorSource ? String(anchorSource) : null,
        cleanCompleteness,
        endProven ? 1 : 0,
        JSON.stringify(Array.isArray(incompleteReasons) ? incompleteReasons : []),
        seenIds.size,
        eligibleCount,
        doneCount,
        forbiddenCount,
        conflictCount,
        rawEvidence ? JSON.stringify(rawEvidence) : null,
        now,
        now
      );

      this.db.prepare(`
        INSERT INTO project_discovery_state (
          project_url_id, project_index_url, anchor_source, last_discovery_run_id, last_completeness, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_url_id) DO UPDATE SET
          project_index_url = COALESCE(excluded.project_index_url, project_discovery_state.project_index_url),
          anchor_source = COALESCE(excluded.anchor_source, project_discovery_state.anchor_source),
          last_discovery_run_id = excluded.last_discovery_run_id,
          last_completeness = excluded.last_completeness,
          updated_at = excluded.updated_at
      `).run(cleanProj, validIndexUrl, anchorSource ? String(anchorSource) : null, cleanRunId, cleanCompleteness, now);

      this.logEvent(
        'DISCOVERY_RUN_RECORDED',
        {
          discoveryRunId: cleanRunId,
          projectUrlId: cleanProj,
          projectIndexUrl: validIndexUrl,
          anchorSource,
          completeness: cleanCompleteness,
          paginationEndProven: endProven,
          incompleteReasons,
          discoveredCount: seenIds.size,
          eligibleCount,
          doneCount,
          forbiddenCount,
          conflictCount,
        },
        { runId: cleanRunId }
      );

      return {
        ok: true,
        discoveryRunId: cleanRunId,
        projectUrlId: cleanProj,
        projectIndexUrl: validIndexUrl,
        completeness: cleanCompleteness,
        paginationEndProven: endProven,
        eligibleCount,
        doneCount,
        forbiddenCount,
        conflictCount,
        enrolledCount: enrolledNow.length,
        duplicateConflicts,
        rooms: finalRooms,
      };
    });
  }

  logEvent(eventType, detail = {}, { runId = null, roomId = null } = {}) {
    this.db.prepare(`
      INSERT INTO audit_events (ts_iso, run_id, room_id, event_type, detail_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(nowIsoLocal(), runId, roomId, eventType, JSON.stringify(detail));
  }

  recordTurns(roomId, turns, { isStreaming = false, contentChanging = false } = {}) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO turns_seen
        (room_id, turn_index, role, message_id, text_sha256, char_len, text_preview, first_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = nowIsoLocal();
    for (let idx = 0; idx < turns.length; idx += 1) {
      const t = turns[idx];
      // Do NOT lock unfinished streaming/changing turns into turns_seen as finalized
      if (t.streaming || ((isStreaming || contentChanging) && idx === turns.length - 1)) {
        continue;
      }
      stmt.run(
        roomId,
        t.turnIndex,
        t.role,
        t.messageId || null,
        t.textSha256 || sha256(t.text),
        t.charLen ?? String(t.text || '').length,
        String(t.text || '').slice(0, 160),
        now
      );
    }
  }

  recordTranscriptSnapshot({
    runId = null,
    cmdId = null,
    action = null,
    mode = null,
    snapshot,
    tabDiagnostics = null,
    domDiagnostics = undefined,
    runtimeIdentity = null,
    diskIdentity = null,
  }) {
    const rawReasons = Array.isArray(snapshot.incompleteReasons) ? [...snapshot.incompleteReasons] : [];
    const effectiveDiag = domDiagnostics !== undefined ? domDiagnostics : (snapshot.domDiagnostics || null);
    const turnsLen = Number(snapshot.turnsCount ?? (snapshot.turns?.length || 0));

    let completenessStatus =
      typeof snapshot.completenessStatus === 'string' && snapshot.completenessStatus
        ? snapshot.completenessStatus
        : null;
    let diagnosisCategory =
      typeof snapshot.diagnosisCategory === 'string' && snapshot.diagnosisCategory
        ? snapshot.diagnosisCategory
        : null;
    let isFinal =
      typeof snapshot.isFinalSnapshot === 'boolean'
        ? snapshot.isFinalSnapshot
        : !snapshot.conflicts?.isStreaming && !snapshot.contentChanging && rawReasons.length === 0;

    // Defense in depth: host never allows 0-turn snapshot to be marked final without proven empty-room evidence
    if (turnsLen === 0 && !effectiveDiag?.emptyRoomIndicatorDetected) {
      isFinal = false;
      if (!completenessStatus || completenessStatus === 'complete') {
        completenessStatus = effectiveDiag?.loadingIndicators?.isLoading ? 'incomplete' : 'unknown';
      }
      if (!diagnosisCategory || diagnosisCategory === 'complete' || diagnosisCategory === 'empty_room_proven') {
        diagnosisCategory = 'messages_unavailable_in_dom';
      }
      if (rawReasons.length === 0) {
        rawReasons.push('zero_turns_without_empty_room_proof');
      }
    }
    if (!completenessStatus) {
      completenessStatus = isFinal ? 'complete' : 'incomplete';
    }
    if (!diagnosisCategory) {
      diagnosisCategory = isFinal ? (turnsLen > 0 ? 'complete' : 'empty_room_proven') : 'streaming_or_changing';
    }
    const incompleteReasons = Array.from(new Set(rawReasons));

    const safeSnapshot = {
      ok: snapshot.ok !== false,
      cmdId: cmdId || null,
      action: action || null,
      mode: mode || null,
      roomId: snapshot.roomId,
      projectUrlId: snapshot.projectUrlId,
      url: snapshot.url,
      documentTitle: snapshot.documentTitle || '',
      isStreaming: Boolean(snapshot.conflicts?.isStreaming),
      contentChanging: Boolean(snapshot.contentChanging),
      completenessStatus,
      diagnosisCategory,
      isFinalSnapshot: isFinal,
      snapshotIncomplete: !isFinal,
      incompleteReasons,
      hasActiveInlineEdit: Boolean(snapshot.conflicts?.hasActiveInlineEdit),
      visibilityState: snapshot.conflicts?.visibilityState || null,
      tabDiagnostics: tabDiagnostics || null,
      domDiagnostics: effectiveDiag,
      runtimeIdentity: runtimeIdentity || null,
      turnsCount: turnsLen,
      composer: {
        found: Boolean(snapshot.composer?.found),
        empty: Boolean(snapshot.composer?.empty),
        charLen: Number(snapshot.composer?.charLen || 0),
        draftSha256: snapshot.composer?.draftSha256 || null,
        composerFocused: Boolean(snapshot.composer?.composerFocused),
        composerActiveElement: Boolean(snapshot.composer?.composerActiveElement),
        dormantActiveElementInHiddenTab: Boolean(snapshot.composer?.dormantActiveElementInHiddenTab),
        hasDocumentFocus: Boolean(snapshot.composer?.hasDocumentFocus),
        visibilityState: snapshot.composer?.visibilityState || null,
      },
      turns: snapshot.turns || [],
    };
    this.db.prepare(`
      INSERT INTO transcript_snapshots (
        ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming,
        is_final, completeness_status, diagnosis_category,
        incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json,
        runtime_identity_json, disk_identity_json,
        turns_count, composer_empty, composer_char_len, snapshot_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nowIsoLocal(),
      runId,
      cmdId,
      action,
      mode,
      String(snapshot.roomId || '').toLowerCase(),
      String(snapshot.url || ''),
      String(snapshot.documentTitle || ''),
      safeSnapshot.isStreaming ? 1 : 0,
      isFinal ? 1 : 0,
      completenessStatus,
      diagnosisCategory,
      JSON.stringify(incompleteReasons),
      JSON.stringify(tabDiagnostics || []),
      effectiveDiag ? JSON.stringify(effectiveDiag) : null,
      runtimeIdentity ? JSON.stringify(runtimeIdentity) : null,
      diskIdentity ? JSON.stringify(diskIdentity) : null,
      safeSnapshot.turnsCount,
      safeSnapshot.composer.empty ? 1 : 0,
      safeSnapshot.composer.charLen,
      JSON.stringify(safeSnapshot)
    );
    return {
      isFinalSnapshot: isFinal,
      snapshotIncomplete: !isFinal,
      completenessStatus,
      diagnosisCategory,
      incompleteReasons,
      domDiagnostics: effectiveDiag,
    };
  }

  getSend(idempotencyKey) {
    return this.db.prepare('SELECT * FROM outgoing_sends WHERE idempotency_key = ?').get(idempotencyKey);
  }

  getUnresolvedSends(roomId) {
    return this.db.prepare(`
      SELECT * FROM outgoing_sends
      WHERE room_id = ? AND status IN ('planned', 'sending_ambiguous', 'sent_unconfirmed')
      ORDER BY created_at ASC
    `).all(roomId);
  }

  authorizePreSend({
    runId,
    roomId,
    kind,
    turnSeq,
    payloadText,
    provenanceTag,
    marker,
    idempotencyTag,
    preSnapshot,
  }) {
    const tState = this.getTransportState();
    if (tState.stopped) {
      return { approved: false, reason: `TRANSPORT_STOPPED: ${tState.stop_reason}` };
    }

    const unresolved = this.getUnresolvedSends(roomId);
    if (unresolved.length > 0) {
      return {
        approved: false,
        reason: `UNRESOLVED_AMBIGUOUS_SEND_REQUIRES_RECONCILE: key=${unresolved[0].idempotency_key} status=${unresolved[0].status}`,
        unresolvedKey: unresolved[0].idempotency_key,
      };
    }

    const idempotencyKey = `${runId}:${roomId}:${kind}:${turnSeq}`;
    const existing = this.getSend(idempotencyKey);
    if (existing) {
      if (existing.status === 'confirmed_in_transcript') {
        return { approved: false, reason: 'ALREADY_CONFIRMED_IN_TRANSCRIPT', idempotencyKey };
      }
      if (existing.status !== 'aborted_unsent') {
        return { approved: false, reason: `SEND_NOT_RETRYABLE_STATUS_${existing.status}`, idempotencyKey };
      }
    }

    // Check if idempotencyTag already landed in preSnapshot transcript
    const preMatches = (preSnapshot?.turns || []).filter((t) =>
      normalizeText(t.text).includes(normalizeText(idempotencyTag))
    );
    if (preMatches.length > 0) {
      return {
        approved: false,
        reason: 'IDEMPOTENCY_TAG_ALREADY_IN_TRANSCRIPT',
        idempotencyKey,
        foundTurnIndex: preMatches[0].turnIndex,
      };
    }

    const payloadSha = sha256(normalizeText(payloadText));
    const composer = preSnapshot?.composer || {};
    if (!composer.found) {
      return { approved: false, reason: 'COMPOSER_NOT_FOUND' };
    }
    if (!composer.empty && composer.draftSha256 !== payloadSha) {
      return { approved: false, reason: 'ABORT_FOREIGN_DRAFT_PRESENT', foreignDraftCharLen: composer.charLen };
    }
    if (preSnapshot?.conflicts?.isStreaming) {
      return { approved: false, reason: 'DEFER_ASSISTANT_STREAMING' };
    }
    if (preSnapshot?.conflicts?.hasActiveInlineEdit) {
      return { approved: false, reason: 'DEFER_USER_INLINE_EDIT' };
    }

    const now = nowIsoLocal();
    if (existing && existing.status === 'aborted_unsent') {
      this.db.prepare(`
        UPDATE outgoing_sends
        SET status = 'sending_ambiguous', certainty = 'ambiguous',
            pre_send_turns_count = ?, updated_at = ?, error_msg = NULL
        WHERE idempotency_key = ?
      `).run(preSnapshot?.turnsCount ?? 0, now, idempotencyKey);
    } else {
      this.db.prepare(`
        INSERT INTO outgoing_sends (
          idempotency_key, run_id, room_id, kind, turn_seq, payload_sha256,
          provenance_tag, marker, idempotency_tag, status, certainty,
          actual_dom_role, human_approval, pre_send_turns_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending_ambiguous', 'ambiguous', 'user', 0, ?, ?, ?)
      `).run(
        idempotencyKey, runId, roomId, kind, turnSeq, payloadSha,
        provenanceTag, marker, idempotencyTag, preSnapshot?.turnsCount ?? 0, now, now
      );
    }

    this.logEvent('PRE_SEND_AUTHORIZED_AMBIGUOUS', {
      idempotencyKey,
      kind,
      turnSeq,
      provenanceTag,
      actualDomRole: 'user',
      humanApproval: false,
    }, { runId, roomId });

    return { approved: true, idempotencyKey, payloadSha256: payloadSha };
  }

  recordClickOutcome({ idempotencyKey, certainty, populateMethod = null, error = null }) {
    const existing = this.getSend(idempotencyKey);
    if (!existing) throw new Error(`UNKNOWN_IDEMPOTENCY_KEY: ${idempotencyKey}`);
    const now = nowIsoLocal();

    if (certainty === 'not_sent') {
      this.db.prepare(`
        UPDATE outgoing_sends
        SET status = 'aborted_unsent', certainty = 'not_sent', populate_method = ?, updated_at = ?, error_msg = ?
        WHERE idempotency_key = ?
      `).run(populateMethod, now, error ? String(error) : null, idempotencyKey);
    } else if (certainty === 'sent') {
      this.db.prepare(`
        UPDATE outgoing_sends
        SET status = 'sent_unconfirmed', certainty = 'sent', populate_method = ?, updated_at = ?, error_msg = ?
        WHERE idempotency_key = ?
      `).run(populateMethod, now, error ? String(error) : null, idempotencyKey);
    } else {
      this.db.prepare(`
        UPDATE outgoing_sends
        SET status = 'sending_ambiguous', certainty = 'ambiguous', populate_method = ?, updated_at = ?, error_msg = ?
        WHERE idempotency_key = ?
      `).run(populateMethod, now, error ? String(error) : null, idempotencyKey);
    }

    this.logEvent('SEND_CLICK_OUTCOME', {
      idempotencyKey,
      certainty,
      populateMethod,
      error,
    }, { runId: existing.run_id, roomId: existing.room_id });

    return this.getSend(idempotencyKey);
  }

  reconcileTranscript({ idempotencyKey, postSnapshot }) {
    const existing = this.getSend(idempotencyKey);
    if (!existing) throw new Error(`UNKNOWN_IDEMPOTENCY_KEY: ${idempotencyKey}`);
    if (
      postSnapshot?.roomId &&
      String(postSnapshot.roomId).trim().toLowerCase() !== String(existing.room_id || '').trim().toLowerCase()
    ) {
      throw new Error(
        `RECONCILE_ROOM_ID_MISMATCH: expected=${existing.room_id} got=${postSnapshot.roomId}`
      );
    }

    const turns = postSnapshot?.turns || [];
    this.recordTurns(existing.room_id, turns);

    const needle = normalizeText(existing.idempotency_tag);
    const matchingTurns = turns.filter((t) => normalizeText(t.text).includes(needle));
    const userMatching = matchingTurns.filter((t) => t.role === 'user');
    const now = nowIsoLocal();

    if (matchingTurns.length === 1 && userMatching.length === 1) {
      const confirmedTurn = userMatching[0];
      this.db.prepare(`
        UPDATE outgoing_sends
        SET status = 'confirmed_in_transcript', certainty = 'sent',
            confirmed_turn_index = ?, updated_at = ?, error_msg = NULL
        WHERE idempotency_key = ?
      `).run(confirmedTurn.turnIndex, now, idempotencyKey);
      this.logEvent('RECONCILED_EXACTLY_ONCE', {
        idempotencyKey,
        confirmedTurnIndex: confirmedTurn.turnIndex,
        actualDomRole: confirmedTurn.role,
        occurrences: 1,
      }, { runId: existing.run_id, roomId: existing.room_id });
      return {
        ok: true,
        status: 'confirmed_in_transcript',
        occurrences: 1,
        confirmedTurnIndex: confirmedTurn.turnIndex,
        actualDomRole: confirmedTurn.role,
        humanApproval: false,
      };
    }

    if (matchingTurns.length > 1) {
      this.latchStop('DUPLICATE_SEND_DETECTED_IN_TRANSCRIPT', {
        detail: { idempotencyKey, occurrences: matchingTurns.length },
      });
      return {
        ok: false,
        status: 'duplicate_detected',
        occurrences: matchingTurns.length,
      };
    }

    // Not found yet in transcript; keep sending_ambiguous/sent_unconfirmed so worker NEVER auto-resends!
    this.logEvent('RECONCILED_NOT_YET_VISIBLE', {
      idempotencyKey,
      currentStatus: existing.status,
      certainty: existing.certainty,
    }, { runId: existing.run_id, roomId: existing.room_id });
    return {
      ok: false,
      status: 'unconfirmed_not_in_transcript',
      occurrences: 0,
      certainty: existing.certainty,
    };
  }

  reconcilePendingSendsFromSnapshot({ roomId, postSnapshot }) {
    const cleanRoom = String(roomId || '').toLowerCase();
    if (!cleanRoom || !postSnapshot) return [];
    const unresolved = this.getUnresolvedSends(cleanRoom);
    if (unresolved.length === 0) return [];
    const results = [];
    for (const row of unresolved) {
      const rec = this.reconcileTranscript({
        idempotencyKey: row.idempotency_key,
        postSnapshot,
      });
      results.push({ idempotencyKey: row.idempotency_key, ...rec });
    }
    return results;
  }

  getLatestSnapshot(roomId = null) {
    if (roomId) {
      return this.db
        .prepare('SELECT * FROM transcript_snapshots WHERE room_id = ? ORDER BY id DESC LIMIT 1')
        .get(String(roomId).toLowerCase()) || null;
    }
    return this.db.prepare('SELECT * FROM transcript_snapshots ORDER BY id DESC LIMIT 1').get() || null;
  }

  // Recover original lineage even for tasks created before root preservation.
  masterTask(task) {
    const seen = new Set();
    while (task?.parent_task_id) {
      if (seen.has(task.task_id)) throw Error('LINEAGE_CYCLE');
      seen.add(task.task_id);
      const parent = this.getPilotTask(task.parent_task_id);
      if (!parent || ['room_id','project_id','project_url_id'].some(k=>parent[k]!==task[k]) ||
          parent.plan_id !== task.parent_plan_id) throw Error('INVALID_MASTER_LINEAGE');
      task = parent;
    }
    return task;
  }

  getPilotPlan(planId) {
    if (!planId) return null;
    return this.db.prepare('SELECT * FROM pilot_plans WHERE plan_id = ?').get(String(planId)) || null;
  }

  listPilotPlans({ projectId = null, roomId = null } = {}) {
    if (projectId && roomId) {
      return this.db
        .prepare('SELECT * FROM pilot_plans WHERE project_id = ? AND room_id = ? ORDER BY turn_index ASC, created_at ASC')
        .all(String(projectId), String(roomId).toLowerCase());
    }
    if (projectId) {
      return this.db
        .prepare('SELECT * FROM pilot_plans WHERE project_id = ? ORDER BY turn_index ASC, created_at ASC')
        .all(String(projectId));
    }
    return this.db.prepare('SELECT * FROM pilot_plans ORDER BY created_at DESC LIMIT 50').all();
  }

  registerPilotPlan({
    planId,
    projectId,
    roomId,
    projectUrlId,
    runId = null,
    turnIndex,
    messageId = null,
    turnTextSha256,
    planSha256,
    goalText,
    planJson,
    parentTaskId = null,
    parentPlanId = null,
    revisionScope = null,
    scopeDecision = null,
    scopeReasons = null,
  }) {
    const cleanRoom = String(roomId || '').toLowerCase();
    const cleanProj = String(projectUrlId || '').toLowerCase();
    const cleanPlanId = String(planId || '').trim();
    if (!cleanPlanId || !projectId || !cleanRoom || !cleanProj || !turnTextSha256 || !planSha256) {
      throw new Error('INVALID_PILOT_PLAN_FIELDS');
    }

    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;

      const byRoomTurnHash = this.db
        .prepare('SELECT * FROM pilot_plans WHERE room_id = ? AND turn_text_sha256 = ? AND plan_sha256 = ?')
        .get(cleanRoom, turnTextSha256, planSha256);
      if (byRoomTurnHash) {
        this.db.exec('COMMIT');
        inTx = false;
        return { inserted: false, plan: byRoomTurnHash };
      }

      const byId = this.getPilotPlan(cleanPlanId);
      if (byId) {
        if (byId.plan_sha256 === planSha256 && byId.room_id === cleanRoom && byId.project_id === projectId) {
          this.db.exec('COMMIT');
          inTx = false;
          return { inserted: false, plan: byId };
        }
        this.db.exec('ROLLBACK');
        inTx = false;
        return {
          inserted: false,
          conflict: true,
          reason: `PLAN_ID_ALREADY_EXISTS_WITH_DIFFERENT_HASH: ${cleanPlanId}`,
          existing: byId,
        };
      }

      // Resolve optional parent task/plan lineage for revision cycles
      let resolvedParentTaskId = parentTaskId ? String(parentTaskId).trim() : null;
      let resolvedParentPlanId = parentPlanId ? String(parentPlanId).trim() : null;
      let resolvedRootPlanId = cleanPlanId;

      if (resolvedParentTaskId || resolvedParentPlanId) {
        const parentTask = resolvedParentTaskId ? this.getPilotTask(resolvedParentTaskId) : null;
        if (resolvedParentTaskId && !parentTask) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return { inserted: false, conflict: true, reason: `PARENT_TASK_NOT_FOUND: ${resolvedParentTaskId}` };
        }
        if (parentTask && (parentTask.project_id !== projectId || parentTask.room_id !== cleanRoom)) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return { inserted: false, conflict: true, reason: 'PARENT_TASK_PROJECT_OR_ROOM_MISMATCH' };
        }
        if (parentTask && !['audited_needs_revision', 'delivered_awaiting_audit'].includes(parentTask.status)) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return {
            inserted: false,
            conflict: true,
            reason: `PARENT_TASK_NOT_REVISABLE_STATUS: ${parentTask.status}`,
          };
        }
        if (parentTask) {
          const existingChild = this.db
            .prepare('SELECT task_id FROM pilot_tasks WHERE project_id = ? AND parent_task_id = ? LIMIT 1')
            .get(projectId, parentTask.task_id);
          if (existingChild) {
            this.db.exec('ROLLBACK');
            inTx = false;
            return {
              inserted: false,
              conflict: true,
              reason: `PARENT_TASK_ALREADY_SPAWNED_REVISION: ${existingChild.task_id}`,
            };
          }
        }
        if (parentTask && resolvedParentPlanId && parentTask.plan_id !== resolvedParentPlanId) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return { inserted: false, conflict: true, reason: 'PARENT_PLAN_MISMATCH_WITH_PARENT_TASK' };
        }
        if (parentTask && !resolvedParentPlanId) {
          resolvedParentPlanId = parentTask.plan_id;
        }
        const parentPlan = resolvedParentPlanId ? this.getPilotPlan(resolvedParentPlanId) : null;
        if (resolvedParentPlanId && !parentPlan) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return { inserted: false, conflict: true, reason: `PARENT_PLAN_NOT_FOUND: ${resolvedParentPlanId}` };
        }
        resolvedRootPlanId =
          this.masterTask(parentTask)?.plan_id ||
          parentPlan?.root_plan_id ||
          parentPlan?.plan_id ||
          cleanPlanId;
      }

      const now = nowIsoLocal();
      const activeTask = this.getActivePilotTask(projectId);
      if (!activeTask) {
        this.db
          .prepare(
            "UPDATE pilot_plans SET status = 'superseded', updated_at = ? WHERE project_id = ? AND room_id = ? AND status = 'registered' AND turn_index < ?"
          )
          .run(now, projectId, cleanRoom, Number(turnIndex));
      }

      const finalScopeDecision = scopeDecision || (resolvedParentTaskId ? 'CLARIFICATION_REQUIRED' : 'ROOT_PLAN');
      const finalScopeReasonsJson = Array.isArray(scopeReasons)
        ? JSON.stringify(scopeReasons)
        : scopeReasons
          ? JSON.stringify([String(scopeReasons)])
          : null;

      this.db.prepare(`
        INSERT INTO pilot_plans (
          plan_id, project_id, room_id, project_url_id, run_id,
          turn_index, message_id, turn_text_sha256, plan_sha256,
          goal_text, plan_json, parent_task_id, parent_plan_id, root_plan_id, revision_scope,
          scope_decision, scope_reasons_json,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?, ?)
      `).run(
        cleanPlanId,
        projectId,
        cleanRoom,
        cleanProj,
        runId,
        Number(turnIndex),
        messageId ? String(messageId) : null,
        String(turnTextSha256),
        String(planSha256),
        String(goalText || ''),
        typeof planJson === 'string' ? planJson : JSON.stringify(planJson),
        resolvedParentTaskId,
        resolvedParentPlanId,
        resolvedRootPlanId,
        revisionScope ? String(revisionScope) : null,
        finalScopeDecision,
        finalScopeReasonsJson,
        now,
        now
      );

      this.logEvent(
        'PILOT_PLAN_REGISTERED',
        {
          planId: cleanPlanId,
          projectId,
          planSha256,
          turnIndex: Number(turnIndex),
          parentTaskId: resolvedParentTaskId,
          parentPlanId: resolvedParentPlanId,
          rootPlanId: resolvedRootPlanId,
          scopeDecision: finalScopeDecision,
          scopeReasons: Array.isArray(scopeReasons) ? scopeReasons : [],
        },
        { runId, roomId: cleanRoom }
      );

      this.db.exec('COMMIT');
      inTx = false;
      return { inserted: true, plan: this.getPilotPlan(cleanPlanId) };
    } catch (err) {
      if (inTx) {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
      throw err;
    }
  }

  getPendingAuditTask(projectId) {
    return (
      this.db
        .prepare("SELECT * FROM pilot_tasks WHERE project_id = ? AND status = 'delivered_awaiting_audit' ORDER BY created_at DESC LIMIT 1")
        .get(String(projectId || '')) || null
    );
  }

  getLatestAuditedRevisionTask(projectId) {
    if (!projectId) return null;
    return (
      this.db
        .prepare(
          `SELECT t.*
           FROM pilot_tasks t
           WHERE t.project_id = ?
             AND t.status = 'audited_needs_revision'
             AND NOT EXISTS (
               SELECT 1 FROM pilot_tasks c
               WHERE c.project_id = t.project_id
                 AND c.parent_task_id = t.task_id
             )
           ORDER BY t.cycle_seq DESC, t.created_at DESC
           LIMIT 1`
        )
        .get(String(projectId)) || null
    );
  }

  getActivePilotTask(projectId) {
    if (!projectId) return null;
    return (
      this.db
        .prepare('SELECT * FROM pilot_tasks WHERE project_id = ? AND active_lock = 1 LIMIT 1')
        .get(String(projectId)) || null
    );
  }

  getPilotTask(taskId) {
    if (!taskId) return null;
    return this.db.prepare('SELECT * FROM pilot_tasks WHERE task_id = ?').get(String(taskId)) || null;
  }

  listPilotTasks({ projectId = null } = {}) {
    if (projectId) {
      return this.db
        .prepare('SELECT * FROM pilot_tasks WHERE project_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(String(projectId));
    }
    return this.db.prepare('SELECT * FROM pilot_tasks ORDER BY created_at DESC LIMIT 50').all();
  }

  _checkDispatchPreconditionsTx(projectId, cleanRoom) {
    const tState = this.getTransportState();
    if (tState?.stopped) {
      return { ok: false, reason: `TRANSPORT_STOPPED: ${tState.stop_reason}` };
    }
    const active = this.getActivePilotTask(projectId);
    if (active) {
      return { ok: false, reason: 'ACTIVE_TASK_ALREADY_IN_PROGRESS', activeTask: active };
    }
    const pendingAudit = this.getPendingAuditTask(projectId);
    if (pendingAudit) {
      return { ok: false, reason: 'PREVIOUS_TASK_AWAITING_GPT_AUDIT', pendingAuditTask: pendingAudit };
    }
    const unresolved = this.getUnresolvedSends(cleanRoom);
    if (unresolved.length > 0) {
      return { ok: false, reason: 'UNRESOLVED_AMBIGUOUS_SEND_REQUIRES_RECONCILE', unresolved };
    }
    return { ok: true };
  }

  approveAndCreatePilotTask({
    taskId,
    planId,
    planSha256 = null,
    projectId,
    roomId,
    projectUrlId,
    approvalTurnIndex,
    currentPlanTurnIndex = null,
    approvalTextSha256,
    runId,
    executorKind,
    executorPromptSha256 = null,
    fsBefore = null,
  }) {
    const cleanRoom = String(roomId || '').toLowerCase();
    const cleanProj = String(projectUrlId || '').toLowerCase();
    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;

      const pre = this._checkDispatchPreconditionsTx(projectId, cleanRoom);
      if (!pre.ok) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return pre;
      }

      const plan = this.getPilotPlan(planId);
      if (!plan) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'PLAN_NOT_FOUND' };
      }
      if (plan.project_id !== projectId || plan.room_id !== cleanRoom || plan.project_url_id !== cleanProj) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'PLAN_ROOM_OR_PROJECT_MISMATCH' };
      }
      if (plan.status !== 'registered') {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: `PLAN_NOT_PENDING_APPROVAL: status=${plan.status}` };
      }
      if (planSha256 && plan.plan_sha256 !== String(planSha256)) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'PLAN_SHA256_MISMATCH' };
      }
      const effectivePlanTurnIndex =
        currentPlanTurnIndex !== null && currentPlanTurnIndex !== undefined
          ? Number(currentPlanTurnIndex)
          : Number(plan.turn_index);
      if (!Number.isFinite(effectivePlanTurnIndex) || Number(approvalTurnIndex) <= effectivePlanTurnIndex) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'STALE_APPROVAL_BEFORE_OR_AT_PLAN_TURN' };
      }

      const parentTask = plan.parent_task_id ? this.getPilotTask(plan.parent_task_id) : null;
      if (parentTask) {
        const existingChild = this.db
          .prepare('SELECT task_id FROM pilot_tasks WHERE project_id = ? AND parent_task_id = ? LIMIT 1')
          .get(projectId, parentTask.task_id);
        if (existingChild) {
          this.db.exec('ROLLBACK');
          inTx = false;
          return { ok: false, reason: `PARENT_TASK_REVISION_REPLAY_BLOCKED: ${existingChild.task_id}` };
        }
      }
      const master = this.masterTask(parentTask);
      const resetsRootScope = !master;
      const rootPlanId = resetsRootScope ? plan.plan_id : master.plan_id;
      const rootApprovalSha = resetsRootScope
        ? String(approvalTextSha256)
        : master.approval_text_sha256;
      const cycleSeq = parentTask ? Number(parentTask.cycle_seq || 1) + 1 : 1;

      const now = nowIsoLocal();
      const updPlan = this.db.prepare(`
        UPDATE pilot_plans
        SET status = 'approved',
            approved_by_turn_index = ?,
            approved_by_sha256 = ?,
            approved_at = ?,
            updated_at = ?
        WHERE plan_id = ? AND status = 'registered'
      `).run(Number(approvalTurnIndex), String(approvalTextSha256), now, now, plan.plan_id);
      if (!updPlan || updPlan.changes !== 1) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'ATOMIC_PLAN_APPROVAL_CONFLICT' };
      }

      this.db.prepare(`
        INSERT INTO pilot_tasks (
          task_id, project_id, room_id, project_url_id, plan_id, plan_sha256,
          parent_task_id, parent_plan_id, root_plan_id, root_approval_text_sha256, cycle_seq,
          approval_turn_index, approval_text_sha256, authorization_source,
          source_audit_turn_index, source_audit_text_sha256, run_id, status, active_lock,
          executor_kind, executor_prompt_sha256, fs_before_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'explicit_human_approval', ?, ?, ?, 'dispatched_executor', 1, ?, ?, ?, ?, ?)
      `).run(
        String(taskId),
        String(projectId),
        cleanRoom,
        cleanProj,
        plan.plan_id,
        plan.plan_sha256,
        plan.parent_task_id || null,
        plan.parent_plan_id || null,
        rootPlanId,
        rootApprovalSha,
        cycleSeq,
        Number(approvalTurnIndex),
        String(approvalTextSha256),
        parentTask?.audit_turn_index ?? null,
        parentTask?.audit_text_sha256 ?? null,
        String(runId),
        String(executorKind),
        executorPromptSha256 ? String(executorPromptSha256) : null,
        fsBefore ? JSON.stringify(fsBefore) : null,
        now,
        now
      );

      this.logEvent(
        'PILOT_PLAN_APPROVED_AND_TASK_LOCKED',
        {
          taskId,
          planId: plan.plan_id,
          planSha256: plan.plan_sha256,
          parentTaskId: plan.parent_task_id || null,
          parentPlanId: plan.parent_plan_id || null,
          rootPlanId,
          cycleSeq,
          authorizationSource: 'explicit_human_approval',
          projectId,
          approvalTurnIndex: Number(approvalTurnIndex),
          effectivePlanTurnIndex,
          historicalPlanTurnIndex: Number(plan.turn_index),
          approvalTextSha256,
        },
        { runId, roomId: cleanRoom }
      );

      this.db.exec('COMMIT');
      inTx = false;
      return { ok: true, plan: this.getPilotPlan(plan.plan_id), task: this.getPilotTask(taskId) };
    } catch (err) {
      if (inTx) {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
      throw err;
    }
  }

  authorizeScopedRevisionTask({
    taskId,
    planId,
    planSha256,
    projectId,
    roomId,
    projectUrlId,
    runId,
    executorKind,
    executorPromptSha256 = null,
    fsBefore = null,
    scopeDecision,
    scopeReasons = [],
  }) {
    const cleanRoom = String(roomId || '').toLowerCase();
    const cleanProj = String(projectUrlId || '').toLowerCase();
    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;

      if (scopeDecision !== 'AUTO_REVISE_WITHIN_ROOT_SCOPE') {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: `SCOPE_NOT_AUTO_AUTHORIZED: ${scopeDecision || 'unknown'}` };
      }

      const pre = this._checkDispatchPreconditionsTx(projectId, cleanRoom);
      if (!pre.ok) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return pre;
      }

      const plan = this.getPilotPlan(planId);
      if (!plan) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'REVISION_PLAN_NOT_FOUND' };
      }
      if (plan.project_id !== projectId || plan.room_id !== cleanRoom || plan.project_url_id !== cleanProj) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'REVISION_PLAN_ROOM_OR_PROJECT_MISMATCH' };
      }
      if (plan.status !== 'registered') {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: `REVISION_PLAN_NOT_PENDING: status=${plan.status}` };
      }
      if (planSha256 && plan.plan_sha256 !== String(planSha256)) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'REVISION_PLAN_SHA256_MISMATCH' };
      }
      if (!plan.parent_task_id || !plan.parent_plan_id) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'REVISION_PARENT_LINEAGE_REQUIRED' };
      }

      const parentTask = this.getPilotTask(plan.parent_task_id);
      if (!parentTask || parentTask.project_id !== projectId || parentTask.room_id !== cleanRoom) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'REVISION_PARENT_TASK_INVALID' };
      }
      if (parentTask.status !== 'audited_needs_revision' || parentTask.audit_verdict !== 'REVISION_REQUIRED') {
        this.db.exec('ROLLBACK');
        inTx = false;
        return {
          ok: false,
          reason: `PARENT_TASK_NOT_AUDITED_FOR_REVISION: status=${parentTask.status} verdict=${parentTask.audit_verdict}`,
        };
      }
      if (
        parentTask.delivery_confirmed_turn_index === null ||
        parentTask.delivery_confirmed_turn_index === undefined ||
        parentTask.audit_turn_index === null ||
        parentTask.audit_turn_index === undefined ||
        !parentTask.audit_text_sha256
      ) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'PARENT_AUDIT_EVIDENCE_INCOMPLETE' };
      }

      const existingChild = this.db
        .prepare('SELECT task_id FROM pilot_tasks WHERE project_id = ? AND parent_task_id = ? LIMIT 1')
        .get(projectId, parentTask.task_id);
      if (existingChild) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: `PARENT_TASK_REVISION_REPLAY_BLOCKED: ${existingChild.task_id}` };
      }

      if (
        Number(plan.turn_index) < Number(parentTask.audit_turn_index) ||
        Number(plan.turn_index) <= Number(parentTask.delivery_confirmed_turn_index)
      ) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'STALE_REVISION_PLAN_TURN_ORDER' };
      }

      const rootPlanId = this.masterTask(parentTask).plan_id;
      const rootPlan = this.getPilotPlan(rootPlanId);
      const rootApprovalSha = this.masterTask(parentTask).approval_text_sha256;
      const rootApprovalTurn =
        rootPlan?.approved_by_turn_index !== null && rootPlan?.approved_by_turn_index !== undefined
          ? Number(rootPlan.approved_by_turn_index)
          : Number(parentTask.approval_turn_index);
      if (!rootPlan || !rootApprovalSha || !Number.isFinite(rootApprovalTurn)) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'ROOT_APPROVAL_LINEAGE_MISSING' };
      }

      const cycleSeq = Number(parentTask.cycle_seq || 1) + 1;
      const now = nowIsoLocal();
      const updPlan = this.db.prepare(`
        UPDATE pilot_plans
        SET status = 'approved',
            scope_decision = ?,
            scope_reasons_json = ?,
            approved_by_turn_index = ?,
            approved_by_sha256 = ?,
            approved_at = ?,
            updated_at = ?
        WHERE plan_id = ? AND status = 'registered'
      `).run(
        scopeDecision,
        JSON.stringify(scopeReasons || []),
        rootApprovalTurn,
        String(rootApprovalSha),
        now,
        now,
        plan.plan_id
      );
      if (!updPlan || updPlan.changes !== 1) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'ATOMIC_SCOPED_REVISION_APPROVAL_CONFLICT' };
      }

      this.db.prepare(`
        INSERT INTO pilot_tasks (
          task_id, project_id, room_id, project_url_id, plan_id, plan_sha256,
          parent_task_id, parent_plan_id, root_plan_id, root_approval_text_sha256, cycle_seq,
          approval_turn_index, approval_text_sha256, authorization_source,
          source_audit_turn_index, source_audit_text_sha256, run_id, status, active_lock,
          executor_kind, executor_prompt_sha256, fs_before_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'root_approval_scoped_revision', ?, ?, ?, 'dispatched_executor', 1, ?, ?, ?, ?, ?)
      `).run(
        String(taskId),
        String(projectId),
        cleanRoom,
        cleanProj,
        plan.plan_id,
        plan.plan_sha256,
        parentTask.task_id,
        parentTask.plan_id,
        rootPlanId,
        String(rootApprovalSha),
        cycleSeq,
        rootApprovalTurn,
        String(rootApprovalSha),
        Number(parentTask.audit_turn_index),
        String(parentTask.audit_text_sha256),
        String(runId),
        String(executorKind),
        executorPromptSha256 ? String(executorPromptSha256) : null,
        fsBefore ? JSON.stringify(fsBefore) : null,
        now,
        now
      );

      this.logEvent(
        'PILOT_SCOPED_REVISION_AUTHORIZED_AND_LOCKED',
        {
          taskId,
          planId: plan.plan_id,
          planSha256: plan.plan_sha256,
          parentTaskId: parentTask.task_id,
          parentPlanId: parentTask.plan_id,
          rootPlanId,
          rootApprovalTurn,
          rootApprovalSha,
          sourceAuditTurnIndex: Number(parentTask.audit_turn_index),
          sourceAuditTextSha256: String(parentTask.audit_text_sha256),
          cycleSeq,
          authorizationSource: 'root_approval_scoped_revision',
          scopeDecision,
          scopeReasons,
        },
        { runId, roomId: cleanRoom }
      );

      this.db.exec('COMMIT');
      inTx = false;
      return { ok: true, plan: this.getPilotPlan(plan.plan_id), task: this.getPilotTask(taskId), parentTask, rootPlan };
    } catch (err) {
      if (inTx) {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
      throw err;
    }
  }

  recordPilotExecutorOutcome({
    taskId,
    ok,
    executorEditStatus = null,
    conversationId = null,
    promptSha256 = null,
    executorResult = null,
    error = null,
    fsBefore = null,
    fsAfter = null,
  }) {
    const existing = this.getPilotTask(taskId);
    if (!existing) throw new Error(`UNKNOWN_PILOT_TASK: ${taskId}`);
    const now = nowIsoLocal();
    const nextStatus = ok ? 'executor_completed' : 'executor_failed';
    const hasDenied = Array.isArray(executorResult?.deniedActions) && executorResult.deniedActions.length > 0;
    const changedCount =
      Number(executorResult?.fsDiff?.created?.length || 0) + Number(executorResult?.fsDiff?.modified?.length || 0);
    const derivedEditStatus =
      executorEditStatus ||
      (!ok
        ? hasDenied && changedCount > 0
          ? 'partial_files_written_with_denied_actions'
          : hasDenied
            ? 'failed_permission_denied'
            : 'failed'
        : changedCount > 0
          ? 'succeeded_with_file_changes'
          : 'succeeded_no_file_changes');

    this.db.prepare(`
      UPDATE pilot_tasks
      SET status = ?,
          executor_edit_status = ?,
          verification_status = COALESCE(verification_status, 'not_run'),
          executor_conversation_id = COALESCE(?, executor_conversation_id),
          executor_prompt_sha256 = COALESCE(?, executor_prompt_sha256),
          executor_result_json = ?,
          executor_error = ?,
          fs_before_json = COALESCE(?, fs_before_json),
          fs_after_json = COALESCE(?, fs_after_json),
          updated_at = ?
      WHERE task_id = ?
    `).run(
      nextStatus,
      derivedEditStatus,
      conversationId ? String(conversationId) : null,
      promptSha256 ? String(promptSha256) : null,
      executorResult ? JSON.stringify(executorResult) : null,
      error ? String(error) : null,
      fsBefore ? JSON.stringify(fsBefore) : null,
      fsAfter ? JSON.stringify(fsAfter) : null,
      now,
      taskId
    );
    this.logEvent(
      'PILOT_EXECUTOR_FINISHED',
      {
        taskId,
        planId: existing.plan_id,
        ok: Boolean(ok),
        executorEditStatus: derivedEditStatus,
        deniedActionsCount: hasDenied ? executorResult.deniedActions.length : 0,
        conversationId,
        error: error || null,
      },
      { runId: existing.run_id, roomId: existing.room_id }
    );
    return this.getPilotTask(taskId);
  }

  recordPilotVerificationOutcome({
    taskId,
    verificationStatus,
    verificationOk,
    verificationResult = null,
  }) {
    const existing = this.getPilotTask(taskId);
    if (!existing) throw new Error(`UNKNOWN_PILOT_TASK: ${taskId}`);
    const now = nowIsoLocal();
    const cleanStatus = String(verificationStatus || (verificationOk ? 'passed' : 'failed'));
    const okFlag = verificationOk === true ? 1 : 0;

    this.db.prepare(`
      UPDATE pilot_tasks
      SET verification_status = ?,
          verification_ok = ?,
          verification_result_json = ?,
          verified_at = ?,
          updated_at = ?
      WHERE task_id = ?
    `).run(cleanStatus, okFlag, verificationResult ? JSON.stringify(verificationResult) : null, now, now, taskId);

    this.logEvent(
      'PILOT_VERIFICATION_FINISHED',
      {
        taskId,
        planId: existing.plan_id,
        verificationStatus: cleanStatus,
        verificationOk: Boolean(verificationOk),
        runnerKind: verificationResult?.runnerKind || 'bridge_node_verifier',
        passedCount: verificationResult?.bridgeLogicTests?.passedCount ?? null,
        totalCount: verificationResult?.bridgeLogicTests?.totalCount ?? null,
      },
      { runId: existing.run_id, roomId: existing.room_id }
    );
    return this.getPilotTask(taskId);
  }

  attachPilotDeliveryQueued({ taskId, cmdId, idempotencyKey }) {
    const existing = this.getPilotTask(taskId);
    if (!existing) throw new Error(`UNKNOWN_PILOT_TASK: ${taskId}`);
    const now = nowIsoLocal();
    this.db.prepare(`
      UPDATE pilot_tasks
      SET status = 'result_queued_to_room',
          delivery_cmd_id = ?,
          delivery_idempotency_key = ?,
          delivery_status = 'queued',
          updated_at = ?
      WHERE task_id = ?
    `).run(String(cmdId), String(idempotencyKey), now, taskId);
    this.logEvent(
      'PILOT_RESULT_SEND_QUEUED',
      { taskId, cmdId, idempotencyKey },
      { runId: existing.run_id, roomId: existing.room_id }
    );
    return this.getPilotTask(taskId);
  }

  updatePilotDeliveryStatus({
    taskId,
    deliveryStatus,
    taskStatus = null,
    releaseLock = false,
    confirmedTurnIndex = null,
  }) {
    const existing = this.getPilotTask(taskId);
    if (!existing) throw new Error(`UNKNOWN_PILOT_TASK: ${taskId}`);
    const now = nowIsoLocal();
    const nextTaskStatus = taskStatus || existing.status;
    this.db.prepare(`
      UPDATE pilot_tasks
      SET status = ?,
          delivery_status = ?,
          delivery_confirmed_turn_index = COALESCE(?, delivery_confirmed_turn_index),
          active_lock = ?,
          completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE completed_at END,
          updated_at = ?
      WHERE task_id = ?
    `).run(
      nextTaskStatus,
      String(deliveryStatus),
      confirmedTurnIndex !== null && confirmedTurnIndex !== undefined ? Number(confirmedTurnIndex) : null,
      releaseLock ? 0 : 1,
      releaseLock ? 1 : 0,
      now,
      now,
      taskId
    );
    if (releaseLock && (nextTaskStatus === 'delivered_awaiting_audit' || nextTaskStatus === 'delivered_to_room')) {
      this.db.prepare("UPDATE pilot_plans SET status = 'awaiting_audit', updated_at = ? WHERE plan_id = ?")
        .run(now, existing.plan_id);
    }
    this.logEvent(
      'PILOT_DELIVERY_STATUS_UPDATED',
      {
        taskId,
        planId: existing.plan_id,
        deliveryStatus,
        taskStatus: nextTaskStatus,
        confirmedTurnIndex,
        releaseLock: Boolean(releaseLock),
      },
      { runId: existing.run_id, roomId: existing.room_id }
    );
    return this.getPilotTask(taskId);
  }

  recordPilotAuditOutcome({
    taskId,
    planId = null,
    auditTurnIndex,
    auditTextSha256,
    verdict,
    summary = '',
    blockingIssues = [],
    auditObj = null,
  }) {
    const cleanVerdict = String(verdict || '').trim().toUpperCase();
    if (!['PASS', 'REVISION_REQUIRED', 'REJECTED'].includes(cleanVerdict)) {
      return { ok: false, reason: `INVALID_AUDIT_VERDICT: ${verdict}` };
    }

    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;

      const task = this.getPilotTask(taskId);
      if (!task) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'AUDIT_TASK_NOT_FOUND' };
      }
      if (planId && task.plan_id !== String(planId).trim()) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'AUDIT_PLAN_ID_MISMATCH' };
      }
      if (
        task.audit_verdict === cleanVerdict &&
        Number(task.audit_turn_index) === Number(auditTurnIndex) &&
        task.audit_text_sha256 === String(auditTextSha256)
      ) {
        this.db.exec('COMMIT');
        inTx = false;
        return { ok: true, idempotent: true, task };
      }
      if (task.status !== 'delivered_awaiting_audit') {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: `TASK_NOT_AWAITING_AUDIT: status=${task.status}` };
      }
      if (
        task.delivery_confirmed_turn_index !== null &&
        task.delivery_confirmed_turn_index !== undefined &&
        Number(auditTurnIndex) <= Number(task.delivery_confirmed_turn_index)
      ) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, reason: 'STALE_AUDIT_BEFORE_OR_AT_DELIVERY_TURN' };
      }

      if (cleanVerdict === 'PASS') {
        let execParsed = null;
        try {
          execParsed = task.executor_result_json ? JSON.parse(task.executor_result_json) : null;
        } catch {
          execParsed = null;
        }
        if (!execParsed?.ok || task.delivery_status !== 'confirmed_in_transcript') {
          this.db.exec('ROLLBACK');
          inTx = false;
          return {
            ok: false,
            reason: 'CANNOT_COMPLETE_VERIFIED_ON_FAILED_OR_UNCONFIRMED_EXECUTION',
          };
        }
        if (Number(task.verification_ok) !== 1 || task.verification_status !== 'passed') {
          this.db.exec('ROLLBACK');
          inTx = false;
          return {
            ok: false,
            reason: 'CANNOT_COMPLETE_VERIFIED_WITHOUT_PASSED_RUNNER_VERIFICATION',
          };
        }
      }

      const now = nowIsoLocal();
      const nextTaskStatus = cleanVerdict === 'PASS' ? 'completed_verified' : 'audited_needs_revision';
      const nextPlanStatus = cleanVerdict === 'PASS' ? 'completed' : 'revision_required';
      const auditPayload = auditObj || { verdict: cleanVerdict, summary, blockingIssues };

      this.db.prepare(`
        UPDATE pilot_tasks
        SET status = ?,
            audit_verdict = ?,
            audit_turn_index = ?,
            audit_text_sha256 = ?,
            audit_json = ?,
            audited_at = ?,
            updated_at = ?
        WHERE task_id = ?
      `).run(
        nextTaskStatus,
        cleanVerdict,
        Number(auditTurnIndex),
        String(auditTextSha256),
        JSON.stringify(auditPayload),
        now,
        now,
        taskId
      );

      this.db.prepare("UPDATE pilot_plans SET status = ?, updated_at = ? WHERE plan_id = ?")
        .run(nextPlanStatus, now, task.plan_id);

      this.logEvent(
        cleanVerdict === 'PASS' ? 'PILOT_AUDIT_PASS_COMPLETED' : 'PILOT_AUDIT_REVISION_REQUIRED',
        {
          taskId,
          planId: task.plan_id,
          rootPlanId: task.root_plan_id || task.plan_id,
          verdict: cleanVerdict,
          auditTurnIndex: Number(auditTurnIndex),
          summary,
          blockingIssues,
        },
        { runId: task.run_id, roomId: task.room_id }
      );

      this.db.exec('COMMIT');
      inTx = false;
      return { ok: true, idempotent: false, task: this.getPilotTask(taskId), plan: this.getPilotPlan(task.plan_id) };
    } catch (err) {
      if (inTx) {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
      throw err;
    }
  }

  setPilotTaskPreDispatchContext({ taskId, executorPromptSha256 = null, fsBefore = null }) {
    const existing = this.getPilotTask(taskId);
    if (!existing) throw new Error(`UNKNOWN_PILOT_TASK: ${taskId}`);
    const now = nowIsoLocal();
    this.db
      .prepare(
        `UPDATE pilot_tasks
         SET executor_prompt_sha256 = COALESCE(?, executor_prompt_sha256),
             fs_before_json = COALESCE(?, fs_before_json),
             updated_at = ?
         WHERE task_id = ?`
      )
      .run(
        executorPromptSha256 ? String(executorPromptSha256) : null,
        fsBefore ? JSON.stringify(fsBefore) : null,
        now,
        taskId
      );
    return this.getPilotTask(taskId);
  }

  recordFocusMeasurement({ runId = null, opName, summary, typingIntact = null }) {
    this.db.prepare(`
      INSERT INTO focus_measurements (
        ts_iso, run_id, op_name, fg_changed_ever, worker_fg_stolen_count,
        clipboard_changed_ever, typing_intact, summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nowIsoLocal(),
      runId,
      opName,
      summary?.fg_changed_ever ? 1 : 0,
      Number(summary?.worker_fg_stolen_count || 0),
      summary?.clipboard_changed_ever ? 1 : 0,
      typingIntact === null ? null : (typingIntact ? 1 : 0),
      JSON.stringify(summary || {})
    );
  }

  enqueueCommand({
    cmdId,
    action,
    mode = null,
    targetProjectUrlId = null,
    targetRoomId = null,
    runId,
    kind = null,
    turnSeq = null,
    payloadText = null,
    marker = null,
    idempotencyTag = null,
    allowDomFocusFallback = false,
  }) {
    const resolvedMode = resolveActionMode(action, mode);
    const cleanProj = targetProjectUrlId ? String(targetProjectUrlId).trim().toLowerCase() : null;
    const cleanRoom = targetRoomId ? String(targetRoomId).trim().toLowerCase() : null;
    if (cleanProj && !isRegistryScope(cleanProj)) {
      throw new Error(`INVALID_TARGET_PROJECT_URL_ID: ${targetProjectUrlId}`);
    }
    if (cleanRoom) {
      if (!isValidUuid(cleanRoom)) {
        throw new Error(`INVALID_TARGET_ROOM_ID: ${targetRoomId}`);
      }
      if (isForbiddenRoomId(cleanRoom)) {
        throw new Error(`FORBIDDEN_V3_ROOM_BLOCKED: ${cleanRoom}`);
      }
    }
    const now = nowIsoLocal();
    this.db.prepare(`
      INSERT INTO pending_commands (
        cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker,
        idempotency_tag, allow_dom_focus_fallback, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
    `).run(
      cmdId,
      action,
      resolvedMode,
      cleanProj,
      cleanRoom,
      runId,
      kind,
      turnSeq,
      payloadText,
      marker,
      idempotencyTag,
      allowDomFocusFallback ? 1 : 0,
      now,
      now
    );
    return cmdId;
  }

  getCommand(cmdId) {
    if (!cmdId) return null;
    return this.db.prepare('SELECT * FROM pending_commands WHERE cmd_id = ?').get(cmdId) || null;
  }

  claimNextQueuedCommand({ projectMode = false } = {}) {
    if (!projectMode) {
      const row = this.db.prepare(`
        SELECT * FROM pending_commands WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1
      `).get();
      if (!row) return null;
      const resolvedMode =
        row.mode || (Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, row.action) ? ACTION_TO_MODE[row.action] : null);
      const upd = this.db.prepare(`
        UPDATE pending_commands SET status = 'dispatched', mode = COALESCE(mode, ?), updated_at = ? WHERE cmd_id = ? AND status = 'queued'
      `).run(resolvedMode, nowIsoLocal(), row.cmd_id);
      if (!upd || upd.changes !== 1) return null;
      return { ...row, mode: resolvedMode };
    }

    const queuedRows = this.db.prepare(`
      SELECT * FROM pending_commands WHERE status = 'queued' ORDER BY created_at ASC
    `).all();
    if (queuedRows.length === 0) return null;

    const dispatchedRooms = new Set(
      this.db
        .prepare("SELECT LOWER(target_room_id) AS rid FROM pending_commands WHERE status = 'dispatched' AND target_room_id IS NOT NULL")
        .all()
        .map((r) => r.rid)
    );
    const hasDispatchedDiscovery = Boolean(
      this.db
        .prepare("SELECT 1 FROM pending_commands WHERE status = 'dispatched' AND action = 'DISCOVER_PROJECT_ROOMS' LIMIT 1")
        .get()
    );

    for (const row of queuedRows) {
      if (!isRegistryScope(row.target_project_url_id) ||
          (row.action !== 'DISCOVER_PROJECT_ROOMS' && !isValidUuid(row.target_room_id))) {
        this.db.prepare("UPDATE pending_commands SET status = 'failed', result_json = ?, updated_at = ? WHERE cmd_id = ? AND status = 'queued'")
          .run(JSON.stringify({ ok: false, error: 'COMMAND_TARGET_IDENTITY_REQUIRED' }), nowIsoLocal(), row.cmd_id);
        continue;
      }
      const resolvedMode =
        row.mode || (Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, row.action) ? ACTION_TO_MODE[row.action] : null);
      if (row.action === 'DISCOVER_PROJECT_ROOMS') {
        if (hasDispatchedDiscovery) continue;
      } else if (row.target_room_id) {
        const cleanRoom = String(row.target_room_id).toLowerCase();
        if (dispatchedRooms.has(cleanRoom)) continue;
        const roomRow = row.target_project_url_id
          ? this.getRoom(row.target_project_url_id, cleanRoom)
          : this.getRoomById(cleanRoom);
        if (!roomRow || Number(roomRow.eligible) !== 1) {
          continue;
        }
        if (resolvedMode === 'send') {
          if (Number(roomRow.paused) === 1) {
            continue; // paused Room A MUST NOT block Room B!
          }
          if (this.getUnresolvedSends(cleanRoom).length > 0) {
            continue; // unresolved send in Room A MUST NOT block Room B!
          }
        }
      }
      const upd = this.db.prepare(`
        UPDATE pending_commands SET status = 'dispatched', mode = COALESCE(mode, ?), updated_at = ? WHERE cmd_id = ? AND status = 'queued'
      `).run(resolvedMode, nowIsoLocal(), row.cmd_id);
      if (upd && upd.changes === 1) {
        return { ...row, mode: resolvedMode };
      }
    }
    return null;
  }

  cancelQueuedCommand({ cmdId, reason, operatorNote = null, roomId = null }) {
    const cleanCmdId = String(cmdId || '').trim();
    const cleanReason = String(reason || '').trim();
    if (!cleanCmdId) throw new Error('CANCEL_CMD_ID_REQUIRED');
    if (!cleanReason) throw new Error('CANCEL_REASON_REQUIRED');

    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;

      const existing = this.getCommand(cleanCmdId);
      if (!existing) {
        this.db.exec('COMMIT');
        inTx = false;
        return { ok: false, cancelled: false, error: 'COMMAND_NOT_FOUND', cmdId: cleanCmdId };
      }

      if (existing.status !== 'queued') {
        this.db.exec('COMMIT');
        inTx = false;
        return {
          ok: false,
          cancelled: false,
          error: 'COMMAND_NOT_QUEUED',
          cmdId: cleanCmdId,
          currentStatus: existing.status,
          command: existing,
        };
      }

      const now = nowIsoLocal();
      const noteValue = operatorNote ? String(operatorNote) : null;
      const resultObj = {
        cancelled: true,
        reason: cleanReason,
        previousStatus: 'queued',
        cancelledAt: now,
        operatorNote: noteValue,
      };

      const upd = this.db.prepare(`
        UPDATE pending_commands
        SET status = 'cancelled',
            result_json = ?,
            updated_at = ?
        WHERE cmd_id = ? AND status = 'queued'
      `).run(JSON.stringify(resultObj), now, cleanCmdId);

      if (!upd || upd.changes !== 1) {
        this.db.exec('ROLLBACK');
        inTx = false;
        return { ok: false, cancelled: false, error: 'ATOMIC_STATUS_CONFLICT', cmdId: cleanCmdId };
      }

      this.logEvent(
        'CMD_QUEUED_CANCELLED',
        {
          cmdId: existing.cmd_id,
          action: existing.action,
          mode: existing.mode || null,
          previousStatus: 'queued',
          newStatus: 'cancelled',
          reason: cleanReason,
          operatorNote: noteValue,
        },
        { runId: existing.run_id || null, roomId: roomId || null }
      );

      this.db.exec('COMMIT');
      inTx = false;

      const updated = this.getCommand(cleanCmdId);
      return {
        ok: true,
        cancelled: true,
        auditEventType: 'CMD_QUEUED_CANCELLED',
        command: updated,
      };
    } catch (err) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback errors
        }
      }
      throw err;
    }
  }

  completeCommand(cmdId, ok, resultObj, {
    action = null,
    mode = null,
    runtimeIdentity = null,
    diskIdentity = null,
    comparisonStatus = null,
    roomId = null,
  } = {}) {
    const existing = this.getCommand(cmdId);
    const resolvedAction = action || existing?.action || resultObj?.action || null;
    const resolvedMode =
      mode ||
      existing?.mode ||
      resultObj?.mode ||
      (resolvedAction && Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, resolvedAction)
        ? ACTION_TO_MODE[resolvedAction]
        : null);
    const runtimeJson = runtimeIdentity ? JSON.stringify(runtimeIdentity) : null;
    const diskJson = diskIdentity ? JSON.stringify(diskIdentity) : null;
    this.db.prepare(`
      UPDATE pending_commands
      SET status = ?,
          mode = COALESCE(?, mode),
          result_json = ?,
          runtime_identity_json = COALESCE(?, runtime_identity_json),
          disk_identity_json = COALESCE(?, disk_identity_json),
          updated_at = ?
      WHERE cmd_id = ?
    `).run(
      ok ? 'completed' : 'failed',
      resolvedMode,
      JSON.stringify(resultObj || {}),
      runtimeJson,
      diskJson,
      nowIsoLocal(),
      cmdId
    );
    this.logEvent(
      'CMD_RESULT_RECORDED',
      {
        cmdId,
        ok: Boolean(ok),
        action: resolvedAction,
        mode: resolvedMode,
        error: ok ? null : (resultObj?.error || null),
        runtimeIdentity: runtimeIdentity || null,
        diskIdentitySummary: diskIdentity?.summary || null,
        comparisonStatus: comparisonStatus || null,
      },
      { runId: existing?.run_id || resultObj?.runId || null, roomId: roomId || null }
    );
  }

  _runInTx(fn) {
    let inTx = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const out = fn();
      this.db.exec('COMMIT');
      inTx = false;
      return out;
    } catch (err) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    }
  }

  getOutgoingSendsForRoom(roomId) {
    return this.db
      .prepare('SELECT * FROM outgoing_sends WHERE LOWER(room_id) = LOWER(?) ORDER BY created_at ASC')
      .all(String(roomId || ''));
  }

  /**
   * Resolves raw payload_text from pending_commands for confirmed outgoing sends in the same room,
   * strictly verified against outgoing_sends.payload_sha256.
   */
  getConfirmedOutgoingPayloadsForRoom(roomId) {
    const sends = this.getOutgoingSendsForRoom(roomId);
    if (sends.length === 0) return [];
    const sendCmds = this.db
      .prepare(
        "SELECT cmd_id, action, run_id, kind, turn_seq, idempotency_tag, payload_text, status, created_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' AND payload_text IS NOT NULL ORDER BY created_at DESC"
      )
      .all();

    return sends.map((sendRow) => {
      if (sendRow.status !== 'confirmed_in_transcript') {
        return sendRow;
      }
      const expectedSha = String(sendRow.payload_sha256 || '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
        return sendRow;
      }

      const verifiedMatches = sendCmds.filter((cmd) => {
        if (typeof cmd.payload_text !== 'string' || !cmd.payload_text) return false;
        const cmdSha = sha256(normalizeText(cmd.payload_text)).toLowerCase();
        return cmdSha === expectedSha;
      });

      const exactKeyMatch = verifiedMatches.find(
        (cmd) =>
          cmd.run_id === sendRow.run_id &&
          ((cmd.idempotency_tag && cmd.idempotency_tag === sendRow.idempotency_tag) ||
            (cmd.kind === sendRow.kind && Number(cmd.turn_seq) === Number(sendRow.turn_seq)))
      );
      const runScopedMatch = exactKeyMatch || verifiedMatches.find((cmd) => cmd.run_id === sendRow.run_id) || null;
      const matchedCmd = runScopedMatch || (verifiedMatches.length === 1 ? verifiedMatches[0] : null);

      if (!matchedCmd) {
        return sendRow;
      }
      return {
        ...sendRow,
        payload_text: matchedCmd.payload_text,
        pending_cmd_id: matchedCmd.cmd_id,
      };
    });
  }
}
