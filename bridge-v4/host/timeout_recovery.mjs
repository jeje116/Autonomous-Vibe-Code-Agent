import {execFileSync} from 'node:child_process';
import {DEFAULT_AGY_BINARY} from './executor_adapter.mjs';
import {executorTimeoutSeconds} from './pilot_orchestrator.mjs';
import {sha256,normalizeText} from './ledger.mjs';
import {buildProvenancePayload} from './native_host.mjs';
import {checkEnqueueReadiness} from './transport_helpers.mjs';

function idleSession(id) {
  const output = execFileSync(DEFAULT_AGY_BINARY,['conversations','list','--limit','0'],
    {encoding:'utf8',windowsHide:true,timeout:8000});
  return output.split(/\r?\n/).some(line => line.trim().split(/\s+/)[0] === id &&
    /\d\d:\d\d\s+idle\s/i.test(line));
}

// Only report a verified recovery. Never resubmit a task or authorize a plan.
export function queueTimeoutRecovery(ledger, allowedRoom, cfg, taskId, last, idle=idleSession, ready=checkEnqueueReadiness) {
  const t = ledger.getPilotTask(taskId);
  if (!t || t.status !== 'audited_needs_revision' || t.audit_verdict !== 'REVISION_REQUIRED' ||
      t.delivery_status !== 'confirmed_in_transcript' || t.room_id !== cfg.chatgptRoomId ||
      t.project_url_id !== allowedRoom.projectUrlId || t.project_id !== cfg.projectId ||
      last?.role !== 'assistant' || sha256(normalizeText(last.text)) !== t.audit_text_sha256 ||
      !t.executor_conversation_id || !/^print timeout after 3m0s\b/i.test(t.executor_error)) return null;
  const seconds = executorTimeoutSeconds(cfg.executor || {});
  if (!(seconds > 180)) return null;
  const token = sha256([t.room_id,t.task_id].join('|')).slice(0,24);
  const cmdId = 'cmd_timeout_recovery_'+token;
  if (ledger.getCommand(cmdId)) return 'ALREADY_RECORDED';
  if (!ready(ledger,{allowedRoom,mode:'send',action:'SEND_ONCE_WITH_RECONCILE',
      targetRoomId:t.room_id,requirePreSendChecks:true}).ready) return 'DEFERRED';
  try { if (!idle(t.executor_conversation_id)) return 'SESSION_NOT_IDLE'; }
  catch { return 'SESSION_UNVERIFIED'; }
  const runId='RECOVERY-'+token, marker='TIMEOUT_RECOVERY_'+token, idempotencyTag=marker;
  const payloadText=buildProvenancePayload({runId,roomId:t.room_id,roomTitle:cfg.expectedRoomTitle,marker,idempotencyTag,bodyLines:[
    'event: TIMEOUT_RECOVERY_READY',
    'project_id: '+t.project_id, 'parent_task_id: '+t.task_id,'parent_plan_id: '+t.plan_id,
    'CLI conversations list: sesi tugas sebelumnya idle. Batas waktu berikutnya '+seconds+' detik. Belum ada retry atau bukti preflight baru.',
    'GPT: Evaluasi audit terakhir. Bila cukup, terbitkan satu blok <<<BRIDGE_PLAN>>> revisi teknis dengan plan_id baru, kedua parent di atas, tujuan dan batasan tetap, preflight izin, implementasi dan pengujian sesuai rencana. Tutup dengan <<<END_BRIDGE_PLAN>>>. Bila masih terhalang jelaskan kendala. Pesan ini tidak memberikan persetujuan.'
  ]});
  ledger.enqueueCommand({cmdId,action:'SEND_ONCE_WITH_RECONCILE',mode:'send',runId,kind:'timeout_recovery',turnSeq:1,
    payloadText,marker,idempotencyTag,allowDomFocusFallback:false,targetProjectUrlId:t.project_url_id,targetRoomId:t.room_id});
  return 'QUEUED';
}
