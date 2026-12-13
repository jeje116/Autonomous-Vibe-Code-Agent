import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_TO_MODE, ExtensionLedger, normalizeText, sha256 } from './ledger.mjs';
import {
  PROTO_ROOT,
  buildProvenancePayload,
  loadStaticConfig,
} from './native_host.mjs';
import {
  buildCommunicationTestPayload,
  buildInspectReadReport,
  buildInspectSendReport,
  buildStatusReport,
  checkEnqueueReadiness,
  describeStopGuidance,
  inspectPreSendSnapshotFacts,
  verifyAndConfigureRoomUrl,
} from './transport_helpers.mjs';
import { captureDirectoryManifest, verifyExecutorCapability } from './executor_adapter.mjs';
import { DEFAULT_PILOT_CONFIG_PATH, resolvePilotProjectMapping } from './pilot_config.mjs';

export {
  buildCommunicationTestPayload,
  buildInspectReadReport,
  buildInspectSendReport,
  buildStatusReport,
  checkEnqueueReadiness,
  describeStopGuidance,
  inspectPreSendSnapshotFacts,
  verifyAndConfigureRoomUrl,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(PROTO_ROOT, 'state', 'v4ext_ledger.sqlite');
const ALLOWED_ROOM_PATH = path.join(PROTO_ROOT, 'config', 'allowed_room.json');

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) flags[k] = true;
      else {
        flags[k] = next;
        i += 1;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0] || 'status', flags };
}

function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const { allowedRoom: rawAllowedRoom } = loadStaticConfig(
    flags['config-dir'] ? path.resolve(String(flags['config-dir'])) : undefined
  );
  // Keep legacy operator_cli scoped to single-room pilot DB/compatibility
  const allowedRoom = { ...rawAllowedRoom, bridgeMode: 'single_room' };
  const dbPath = flags.db ? path.resolve(String(flags.db)) : DB_PATH;
  const ledger = new ExtensionLedger(dbPath);

  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(buildStatusReport(ledger, { allowedRoom }), null, 2));
      return;
    }

    if (cmd === 'inspect-read') {
      const runId = flags['run-id'] ? String(flags['run-id']) : null;
      const refSha = flags['reference-sha256'] ? String(flags['reference-sha256']) : null;
      const refPayload = flags['reference-file']
        ? fs.readFileSync(path.resolve(String(flags['reference-file'])), 'utf8')
        : null;
      console.log(
        JSON.stringify(
          buildInspectReadReport(ledger, { allowedRoom, runId, referencePayload: refPayload, referenceSha256: refSha }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'stop-emergency') {
      const reason = String(flags.reason || 'OPERATOR_EMERGENCY_STOP');
      const state = ledger.latchStop(reason, { stopCategory: 'emergency', detail: { operatorInitiated: true } });
      console.log(JSON.stringify({ ok: true, transportState: state }, null, 2));
      return;
    }

    if (cmd === 'clear-stop') {
      try {
        const state = ledger.clearStop(flags.note || 'operator_cli_clear', {
          acknowledgeEmergency: Boolean(flags['acknowledge-emergency']),
        });
        console.log(JSON.stringify({ ok: true, transportState: state }, null, 2));
      } catch (err) {
        const tState = ledger.getTransportState();
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: err.message,
              stopGuidance: describeStopGuidance(tState),
              transportState: tState,
            },
            null,
            2
          )
        );
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'set-room-url') {
      const url = String(flags.url || '').trim();
      if (!url) throw new Error('--url "<FULL_CHATGPT_ROOM_URL>" is required');
      const updated = verifyAndConfigureRoomUrl(url, ALLOWED_ROOM_PATH);
      console.log(JSON.stringify({ ok: true, allowedRoom: updated }, null, 2));
      return;
    }

    if (cmd === 'inspect-send') {
      const runId = flags['run-id'] ? String(flags['run-id']) : null;
      const cmdId = flags['cmd-id'] ? String(flags['cmd-id']) : null;
      console.log(
        JSON.stringify(
          buildInspectSendReport(ledger, { allowedRoom, runId, cmdId }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'check-readiness') {
      const mode = flags.mode === 'send' ? 'send' : 'read';
      const action = mode === 'send' ? 'SEND_ONCE_WITH_RECONCILE' : 'READ_TRANSCRIPT';
      const requirePreSendChecks = Boolean(flags['require-pre-send-checks']);
      const report = checkEnqueueReadiness(ledger, {
        allowedRoom,
        mode,
        action,
        requirePreSendChecks,
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.ready) process.exitCode = 1;
      return;
    }

    if (cmd === 'queue-read') {
      const readiness = checkEnqueueReadiness(ledger, {
        allowedRoom,
        mode: 'read',
        action: 'READ_TRANSCRIPT',
      });
      if (!readiness.ready) {
        throw new Error(`READINESS_CHECK_FAILED: ${readiness.blockers.join(' | ')}`);
      }
      const runId = flags['run-id'] || `EXTRUN-${Date.now()}`;
      const cmdId = `cmd_read_${Date.now()}`;
      const mode = ACTION_TO_MODE.READ_TRANSCRIPT;
      ledger.enqueueCommand({ cmdId, action: 'READ_TRANSCRIPT', mode, runId });
      console.log(JSON.stringify({ ok: true, cmdId, action: 'READ_TRANSCRIPT', mode, runId }, null, 2));
      return;
    }

    if (cmd === 'queue-send') {
      if (flags['disallow-focus-fallback'] && flags['allow-dom-focus-fallback']) {
        throw new Error('CONFLICTING_FOCUS_FALLBACK_FLAGS: cannot pass both --disallow-focus-fallback and --allow-dom-focus-fallback');
      }
      const requirePreSendChecks = Boolean(flags['require-pre-send-checks']);
      const readiness = checkEnqueueReadiness(ledger, {
        allowedRoom,
        mode: 'send',
        action: 'SEND_ONCE_WITH_RECONCILE',
        requirePreSendChecks,
      });
      if (!readiness.ready) {
        throw new Error(`READINESS_CHECK_FAILED: ${readiness.blockers.join(' | ')}`);
      }
      const runId = flags['run-id'];
      const marker = flags.marker;
      const kind = flags.kind || 'V4_EXT_TRANSPORT_RESULT';
      const turnSeq = Number(flags['turn-seq'] || 1);
      if (!runId || !marker) throw new Error('--run-id and --marker are required');
      const idempotencyTag = `IDEMP-${runId}-${kind}-${turnSeq}`;
      const idempotencyKey = `${runId}:${allowedRoom.allowedRoomId.toLowerCase()}:${kind}:${turnSeq}`;
      const existingSend = ledger.getSend(idempotencyKey);
      if (existingSend && existingSend.status !== 'aborted_unsent') {
        throw new Error(`PRE_ENQUEUE_IDEMPOTENCY_CONFLICT: status=${existingSend.status} key=${idempotencyKey}`);
      }

      let payloadText;
      let expectedReply = null;
      if (flags['expected-reply'] !== undefined) {
        if (flags['ack-token']) {
          throw new Error('CONFLICTING_FLAGS: cannot pass both --expected-reply and --ack-token');
        }
        expectedReply = String(flags['expected-reply'] || '').trim();
        payloadText = buildCommunicationTestPayload({
          runId,
          roomId: allowedRoom.allowedRoomId,
          roomTitle: allowedRoom.allowedTitle,
          marker,
          idempotencyTag,
          expectedReply,
        });
      } else {
        const bodyLines = flags['ack-token']
          ? [`confirmed_ack_1_token: ${flags['ack-token']}`, `Permintaan ACK 2: Balas "V4_ACK_2 | run_id=${runId} | marker=${marker} | ack_1_token=${flags['ack-token']} | status=OK"`]
          : [`Permintaan ACK 1: Balas tepat satu baris "V4_ACK_1 | run_id=${runId} | marker=${marker} | ack_token=<TOKEN_ACAK_6_KARAKTER>"`];
        payloadText = buildProvenancePayload({
          runId,
          roomId: allowedRoom.allowedRoomId,
          roomTitle: allowedRoom.allowedTitle,
          marker,
          idempotencyTag,
          bodyLines,
        });
      }
      const allowDomFocusFallback = flags['disallow-focus-fallback'] ? false : Boolean(flags['allow-dom-focus-fallback']);
      const cmdId = `cmd_send_${Date.now()}`;
      const mode = ACTION_TO_MODE.SEND_ONCE_WITH_RECONCILE;
      ledger.enqueueCommand({
        cmdId,
        action: 'SEND_ONCE_WITH_RECONCILE',
        mode,
        runId,
        kind,
        turnSeq,
        payloadText,
        marker,
        idempotencyTag,
        allowDomFocusFallback,
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            cmdId,
            action: 'SEND_ONCE_WITH_RECONCILE',
            mode,
            runId,
            kind,
            turnSeq,
            marker,
            idempotencyTag,
            expectedReply,
            allowDomFocusFallback,
            payloadSha256: sha256(normalizeText(payloadText)),
            payloadText,
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'pilot-status') {
      const pilotConfigPath = flags['pilot-config']
        ? path.resolve(String(flags['pilot-config']))
        : DEFAULT_PILOT_CONFIG_PATH;
      let projectMapping = null;
      let mappingError = null;
      try {
        projectMapping = resolvePilotProjectMapping(
          {
            projectUrlId: allowedRoom.projectUrlId,
            roomId: allowedRoom.allowedRoomId,
            roomUrl: allowedRoom.verifiedUrl,
            expectedAllowedRoom: allowedRoom,
          },
          pilotConfigPath
        );
      } catch (err) {
        mappingError = err.message;
      }

      const dirManifest = projectMapping ? captureDirectoryManifest(projectMapping.projectDir) : null;
      const execCap = projectMapping ? verifyExecutorCapability({ binaryPath: projectMapping.executor?.binaryPath }) : null;
      const plans = projectMapping ? ledger.listPilotPlans({ projectId: projectMapping.projectId }) : [];
      const tasks = projectMapping ? ledger.listPilotTasks({ projectId: projectMapping.projectId }) : [];
      const activeTask = projectMapping ? ledger.getActivePilotTask(projectMapping.projectId) : null;
      const pendingAuditTask = projectMapping ? ledger.getPendingAuditTask(projectMapping.projectId) : null;
      const unresolvedSends = allowedRoom.allowedRoomId
        ? ledger.getUnresolvedSends(allowedRoom.allowedRoomId.toLowerCase())
        : [];
      const readinessRead = checkEnqueueReadiness(ledger, { allowedRoom, mode: 'read', action: 'READ_TRANSCRIPT' });
      const readinessSend = checkEnqueueReadiness(ledger, {
        allowedRoom,
        mode: 'send',
        action: 'SEND_ONCE_WITH_RECONCILE',
      });
      const tState = ledger.getTransportState();

      console.log(
        JSON.stringify(
          {
            allowedRoom,
            projectMapping,
            mappingError,
            projectDirManifest: dirManifest,
            executorCapability: execCap,
            activeTask,
            pendingAuditTask,
            pilotPlans: plans,
            pilotTasks: tasks,
            unresolvedSends,
            readinessRead: {
              ready: readinessRead.ready,
              blockers: readinessRead.blockers,
              stopGuidance: readinessRead.stopGuidance,
            },
            readinessSend: {
              ready: readinessSend.ready,
              blockers: readinessSend.blockers,
              stopGuidance: readinessSend.stopGuidance,
            },
            stopGuidance: describeStopGuidance(tState),
            transportState: tState,
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'cancel-queued') {
      const cmdId = String(flags['cmd-id'] || '').trim();
      const reason = String(flags.reason || '').trim();
      if (!cmdId) throw new Error('--cmd-id <CMD_ID> is required');
      if (!reason) throw new Error('--reason "<REASON>" is required');
      const res = ledger.cancelQueuedCommand({
        cmdId,
        reason,
        operatorNote: flags.note ? String(flags.note) : null,
        roomId: allowedRoom.allowedRoomId ? allowedRoom.allowedRoomId.toLowerCase() : null,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    console.log('Usage: node host/operator_cli.mjs <status|pilot-status|check-readiness|inspect-read|inspect-send|stop-emergency|clear-stop|set-room-url|queue-read|queue-send|cancel-queued>');
  } finally {
    ledger.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
