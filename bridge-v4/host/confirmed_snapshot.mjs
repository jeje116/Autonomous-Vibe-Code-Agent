import {normalizeText, sha256} from './ledger.mjs';

const PROVENANCE_HEADER =
  '[BRIDGE_V4_SYSTEM_DATA / AUTOMATED_WORKER_TRANSPORT — BUKAN_PERSETUJUAN_MANUSIA]';
const LOOPBACK_ROOT_URL = 'http://127.0.0.1:8765/';

function matchesAuditorEvidenceWithoutLoopbackUrl(payloadRow, turnNorm) {
  if (payloadRow.kind !== 'V4_PILOT_AUDITOR_EVIDENCE') return false;
  const payloadNorm = normalizeText(payloadRow.payload_text);
  if (
    !payloadNorm.includes(PROVENANCE_HEADER) ||
    !turnNorm.includes(PROVENANCE_HEADER) ||
    !payloadNorm.includes('human_approval: false') ||
    !turnNorm.includes('human_approval: false')
  ) {
    return false;
  }
  if (payloadNorm.split(LOOPBACK_ROOT_URL).length !== 2) return false;
  return normalizeText(payloadNorm.replace(LOOPBACK_ROOT_URL, '')) === turnNorm;
}

export function proveConfirmedCollapsedTurns(snapshot, roomId, payloads) {
  if (!snapshot?.ok || snapshot.roomId?.toLowerCase() !== roomId.toLowerCase()) return snapshot;
  const proofRows = payloads.filter(p => p.status === 'confirmed_in_transcript' && String(p.room_id).toLowerCase() === roomId.toLowerCase() && typeof p.payload_text === 'string' && sha256(normalizeText(p.payload_text)) === p.payload_sha256);
  const proofs=[];
  const turns=snapshot.turns.map((t,i)=>{
    if(t.role!=='user'||!t.hasCollapsedContent) return t;
    const turnNorm = normalizeText(t.text);
    const exactMatch=proofRows.find(p=>normalizeText(p.payload_text)===turnNorm);
    if(exactMatch){
      proofs.push({turnIndex:i,payloadSha256:exactMatch.payload_sha256,reason:'exact_confirmed_payload_in_same_room'});
      return {...t,hasCollapsedContent:false,rawHasCollapsedContent:true};
    }
    const evidenceMatch=proofRows.find(p=>matchesAuditorEvidenceWithoutLoopbackUrl(p,turnNorm));
    if(!evidenceMatch)return t;
    proofs.push({turnIndex:i,payloadSha256:evidenceMatch.payload_sha256,reason:'confirmed_v4_pilot_auditor_evidence_without_loopback_url'});
    return {...t,hasCollapsedContent:false,rawHasCollapsedContent:true};
  });
  if(!proofs.length)return snapshot;
  let reasons=[...(snapshot.incompleteReasons||[])];
  if(!turns.some(t=>t.hasCollapsedContent))reasons=reasons.filter(r=>r!=='collapsed_content_unexpanded');
  const final=reasons.length===0&&!snapshot.conflicts?.isStreaming&&!snapshot.isStreaming&&!snapshot.contentChanging&&!turns.some(t=>t.streaming);
  return {...snapshot,turns,incompleteReasons:reasons,isFinalSnapshot:final,completenessStatus:final?'complete':snapshot.completenessStatus,rawCompleteness:{isFinalSnapshot:snapshot.isFinalSnapshot,incompleteReasons:snapshot.incompleteReasons},confirmedPayloadProofs:proofs};
}
