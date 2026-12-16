import { autoTools } from './tool_policy.mjs';
import { createHash } from 'node:crypto';
import { buildProvenancePayload } from './native_host.mjs';
import { checkEnqueueReadiness } from './transport_helpers.mjs';

export function queuePlanReady(ledger, allowedRoom, roomId, readinessFn = checkEnqueueReadiness) {
 const plans=ledger.db.prepare(
  "SELECT p.* FROM pilot_plans p JOIN room_registry r ON r.room_id=p.room_id AND r.project_url_id=p.project_url_id WHERE p.room_id=? AND p.project_url_id=? AND p.status='registered' AND r.eligible=1 AND r.extracted_project_id=p.project_id AND NOT EXISTS(SELECT 1 FROM pilot_tasks t WHERE t.room_id=p.room_id AND t.active_lock=1)"
 ).all(roomId,allowedRoom.projectUrlId);
 if(plans.length!==1)return {queued:false,reason:'NO_UNIQUE_PENDING_PLAN'};
 const p=plans[0];
 if(p.parent_task_id && p.scope_decision!=='NEW_APPROVAL_REQUIRED')return {queued:false,reason:'NO_CHANGE_APPROVAL_REQUIRED'};
 const token=createHash('sha256').update([allowedRoom.projectUrlId,roomId,p.plan_id,p.plan_sha256].join('|')).digest('hex').slice(0,24);
 const cmdId='cmd_plan_ready_'+token;
 const existing=ledger.getCommand(cmdId);
 if(existing)return {queued:false,reason:'NOTICE_ALREADY_RECORDED',status:existing.status};
 const readiness=readinessFn(ledger,{allowedRoom,mode:'send',action:'SEND_ONCE_WITH_RECONCILE',targetRoomId:roomId,requirePreSendChecks:true});
 if(!readiness.ready)return {queued:false,reason:'NOTICE_DEFERRED',blockers:readiness.blockers};
 const runId='PLANREADY-'+token;
 const marker='PLAN_READY_'+token;
 const idempotencyTag='PLAN_READY_NOTICE_'+token;
 const approval='APPROVE PLAN '+p.plan_id+' SHA256 '+p.plan_sha256.slice(0,12);
 const payloadText=buildProvenancePayload({runId,roomId,roomTitle:allowedRoom.userId+' - '+p.project_id,marker,idempotencyTag,bodyLines:[
  'event: PLAN_READY',
  'cli_tool_approval: '+(autoTools(allowedRoom,p.project_id,roomId)?'AUTO_WITH_SANDBOX':'DEFAULT'),
  'GPT: Sebelum kode approval jelaskan bila AUTO_WITH_SANDBOX aktif, semua alat CLI akan disetujui otomatis selama eksekusi. Sandbox tidak menjamin pembatasan semua alat ke folder proyek.',
  'plan_id: '+p.plan_id,
  'project_id: '+p.project_id,
  'plan_sha256: '+p.plan_sha256,
  'approval_to_copy: '+approval,
  'Ini pemberitahuan otomatis Bridge, bukan persetujuan pengguna dan bukan rencana baru.',
  'GPT: Tampilkan persis baris approval_to_copy dalam satu blok kode agar pengguna dapat menyalinnya sebagai pesan terpisah jika setuju. Jangan menerbitkan ulang rencana atau menganggap pemberitahuan ini sebagai izin eksekusi.'
 ]});
 ledger.enqueueCommand({cmdId,action:'SEND_ONCE_WITH_RECONCILE',mode:'send',runId,kind:'plan_ready',turnSeq:1,payloadText,marker,idempotencyTag,allowDomFocusFallback:false,targetProjectUrlId:allowedRoom.projectUrlId,targetRoomId:roomId});
 return {queued:true,cmdId,planId:p.plan_id};
}
