import fs from 'node:fs';
import path from 'node:path';
import { isProjectModeConfig } from '../extension/sw_core.mjs';
import { ACTION_TO_MODE, sha256 } from './ledger.mjs';
import { checkEnqueueReadiness } from './operator_cli.mjs';
import { captureDirectoryManifest, diffDirectoryManifests, runAgyPrintExecutor } from './executor_adapter.mjs';
import {
  bootstrapAgentsFromBase,
  DEFAULT_ACCOUNT_EFFORT,
  DEFAULT_ACCOUNT_MODEL,
  loadAccountSession,
  verifyOrPersistConversationId,
} from './account_session.mjs';
import { runPilotProjectVerification } from './pilot_verifier.mjs';
import {
  buildPilotExecutorPrompt,
  evaluateRevisionWithinApprovedScope,
  extractStructuredAuditsFromSnapshot,
  extractStructuredPlansFromSnapshot,
  formatPilotResultForRoom,
  isSnapshotStreamingOrChanging,
  isUsableSnapshot,
  normalizeCollapsedOutgoingSnapshot,
  parseExplicitHumanApproval,
} from './pilot_protocol.mjs';

export function buildSendStepArgs({ taskId, turnSeq = 1 }) {
  const kind = 'V4_PILOT_EXECUTOR_RESULT';
  const marker = `MK-PILOT-${taskId}`;
  const idempotencyTag = `IDEMP-${taskId}-${kind}-${turnSeq}`;
  return { kind, turnSeq, marker, idempotencyTag };
}

export function roomOutcome(plans, latestTask, roomId) {
  if (plans.some(p=>p.room_id===roomId && p.status==='registered')) return 'AWAITING_EXPLICIT_HUMAN_APPROVAL';
  if (latestTask?.room_id===roomId && latestTask.status==='completed_verified' && latestTask.audit_verdict==='PASS')
    return 'COMPLETED_VERIFIED_BY_GPT_AUDIT';
  return 'IDLE';
}

export function repeatedFailure(current, previous) {
  if (!previous || current.parent_task_id !== previous.task_id ||
      current.verification_status !== previous.verification_status ||
      current.verification_status === 'passed' || current.executor_error !== previous.executor_error) return false;
  const fingerprint = task => {
    const files = JSON.parse(task.fs_after_json || '{}').files;
    if (!files) return null;
    const v = JSON.parse(task.verification_result_json || '{}');
    return JSON.stringify([Object.keys(files).sort().filter(k=>!k.startsWith('.bridge-v4/')).map(k=>[k,files[k].sha256]),
      v.staticUiChecks?.issues, v.accountPlanChecks?.nodeTests?.map(t=>t.error), v.error]);
  };
  const now = fingerprint(current);
  return now !== null && now === fingerprint(previous);
}

export function executorTimeoutSeconds(cfg) {
  return cfg.printTimeoutSec ?? cfg.timeoutSec ??
    ({low: 300, medium: 600, high: 900, xhigh: 1200}[cfg.effort] ?? 600);
}

export class PilotOrchestrator {
  constructor({
    ledger,
    allowedRoom,
    projectConfig,
    executorRunner = runAgyPrintExecutor,
    verifierRunner = runPilotProjectVerification,
    extensionDir = undefined,
    requireStrictBackgroundSend = false,
    idFactory = () => Date.now(),
  }) {
    if (!ledger) throw new Error('PILOT_LEDGER_REQUIRED');
    if (!allowedRoom) throw new Error('PILOT_ALLOWED_ROOM_REQUIRED');
    if (!projectConfig) throw new Error('PILOT_PROJECT_CONFIG_REQUIRED');

    this.ledger = ledger;
    this.allowedRoom = allowedRoom;
    this.projectConfig = projectConfig;
    this.executorRunner = executorRunner;
    this.verifierRunner = verifierRunner;
    this.extensionDir = extensionDir;
    this.requireStrictBackgroundSend = Boolean(requireStrictBackgroundSend);
    this.idFactory = idFactory;
  }

  reconcileActiveTasksAndSends({ latestSnapshot = null } = {}) {
    const cleanRoomId = String(this.projectConfig.chatgptRoomId || '').toLowerCase();
    let reconciledSends = [];
    if (
      isUsableSnapshot(latestSnapshot) &&
      latestSnapshot.isFinalSnapshot !== false &&
      !isSnapshotStreamingOrChanging(latestSnapshot)
    ) {
      reconciledSends = this.ledger.reconcilePendingSendsFromSnapshot({
        roomId: cleanRoomId,
        postSnapshot: latestSnapshot,
      });
    }

    const active = this.ledger.getActivePilotTask(this.projectConfig.projectId);
    if (!active) {
      return { reconciledSends, activeTask: null };
    }

    if (active.status === 'result_queued_to_room' || active.status === 'result_ambiguous') {
      const cmdRow = active.delivery_cmd_id ? this.ledger.getCommand(active.delivery_cmd_id) : null;
      const sendRow = active.delivery_idempotency_key ? this.ledger.getSend(active.delivery_idempotency_key) : null;

      if (sendRow?.status === 'confirmed_in_transcript') {
        const updated = this.ledger.updatePilotDeliveryStatus({
          taskId: active.task_id,
          taskStatus: 'delivered_awaiting_audit',
          deliveryStatus: 'confirmed_in_transcript',
          confirmedTurnIndex: sendRow.confirmed_turn_index,
          releaseLock: true,
        });
        return { reconciledSends, activeTask: null, settledTask: updated, justDelivered: true };
      }

      if (sendRow && (sendRow.status === 'sending_ambiguous' || sendRow.status === 'sent_unconfirmed')) {
        if (active.status !== 'result_ambiguous' || active.delivery_status !== sendRow.status) {
          const updated = this.ledger.updatePilotDeliveryStatus({
            taskId: active.task_id,
            taskStatus: 'result_ambiguous',
            deliveryStatus: sendRow.status,
            releaseLock: false,
          });
          return { reconciledSends, activeTask: updated };
        }
        return { reconciledSends, activeTask: active };
      }

      if (cmdRow && cmdRow.status === 'failed') {
        if (!sendRow || sendRow.status === 'aborted_unsent') {
          let cmdErr = null;
          try {
            cmdErr = JSON.parse(cmdRow.result_json || '{}')?.error || 'SEND_COMMAND_FAILED_BEFORE_CLICK';
          } catch {
            cmdErr = 'SEND_COMMAND_FAILED_BEFORE_CLICK';
          }
          const execRes = active.executor_result_json ? JSON.parse(active.executor_result_json) : null;
          const retryableStatus = execRes?.ok ? 'executor_completed' : 'executor_failed';
          const updated = this.ledger.updatePilotDeliveryStatus({
            taskId: active.task_id,
            taskStatus: retryableStatus,
            deliveryStatus: `not_sent:${cmdErr}`,
            releaseLock: false,
          });
          return { reconciledSends, activeTask: updated };
        }
      }
    }

    return { reconciledSends, activeTask: this.ledger.getActivePilotTask(this.projectConfig.projectId) };
  }

  enqueueDeliveryIfReady(taskRow) {
    const isProjectMode = isProjectModeConfig(this.allowedRoom);
    const isAccountRoomsMode =
      this.projectConfig?.bridgeMode === 'account_rooms' ||
      this.allowedRoom?.bridgeMode === 'account_rooms';
    const hasTargetedRoom = isProjectMode || isAccountRoomsMode;
    const cleanRoomId = String(this.projectConfig.chatgptRoomId || '').toLowerCase();
    const cleanProjectUrlId = String(this.projectConfig.chatgptProjectUrlId || this.allowedRoom?.projectUrlId || '').toLowerCase();

    const readiness = checkEnqueueReadiness(this.ledger, {
      allowedRoom: this.allowedRoom,
      mode: 'send',
      action: 'SEND_ONCE_WITH_RECONCILE',
      targetRoomId: hasTargetedRoom ? cleanRoomId || null : null,
      requirePreSendChecks: this.requireStrictBackgroundSend,
    });
    if (!readiness.ready) {
      return {
        enqueued: false,
        reason: 'DELIVERY_READINESS_BLOCKED',
        blockers: readiness.blockers,
        readiness,
      };
    }

    if (!this.requireStrictBackgroundSend) {
      const preFacts = readiness.preSendSnapshotChecks;
      if (preFacts?.snapshotFound) {
        const deferBlockers = [];
        if (preFacts.isStreaming) deferBlockers.push('PRE_SEND_ASSISTANT_STREAMING');
        if (preFacts.hasActiveInlineEdit) deferBlockers.push('PRE_SEND_USER_INLINE_EDIT');
        if (preFacts.composerFound && !preFacts.composerEmpty) {
          deferBlockers.push(`ABORT_FOREIGN_DRAFT_PRESENT_PRE_ENQUEUE: charLen=${preFacts.composerCharLen ?? 'unknown'}`);
        }
        if (preFacts.composerFocused) deferBlockers.push('PRE_SEND_COMPOSER_ACTIVELY_FOCUSED');
        const snapRow = this.ledger.getLatestSnapshot?.(this.projectConfig.chatgptRoomId);
        let rawTabs = [];
        try {
          rawTabs = snapRow?.tab_diagnostics_json ? JSON.parse(snapRow.tab_diagnostics_json) : [];
        } catch {
          rawTabs = [];
        }
        const fgRoomTabs = (Array.isArray(rawTabs) ? rawTabs : []).filter(
          (t) =>
            t &&
            t.active === true &&
            !(t.windowFocused === false && t.visibilityState === 'hidden' && t.documentHasFocus === false)
        );
        if (fgRoomTabs.length > 0) {
          deferBlockers.push('DEFER_ROOM_TAB_ACTIVE_IN_FOREGROUND');
        }
        if (deferBlockers.length > 0) {
          return {
            enqueued: false,
            reason: 'DELIVERY_DEFERRED_USER_OR_ROOM_BUSY',
            blockers: deferBlockers,
            readiness,
          };
        }
      }
    }

    const planRow = this.ledger.getPilotPlan(taskRow.plan_id);
    const executorOutcome = taskRow.executor_result_json ? JSON.parse(taskRow.executor_result_json) : {};
    const fsBefore = taskRow.fs_before_json ? JSON.parse(taskRow.fs_before_json) : null;
    const fsAfter = taskRow.fs_after_json ? JSON.parse(taskRow.fs_after_json) : null;
    const fsDiff = diffDirectoryManifests(fsBefore, fsAfter);

    const { kind, turnSeq, marker, idempotencyTag } = buildSendStepArgs({
      taskId: taskRow.task_id,
      turnSeq: 1,
    });
    const expectedIdempKey = `${taskRow.run_id}:${cleanRoomId}:${kind}:${turnSeq}`;
    const existingSend = this.ledger.getSend(expectedIdempKey);
    if (existingSend && existingSend.status !== 'aborted_unsent') {
      if (existingSend.status === 'confirmed_in_transcript') {
        this.ledger.updatePilotDeliveryStatus({
          taskId: taskRow.task_id,
          taskStatus: 'delivered_awaiting_audit',
          deliveryStatus: 'confirmed_in_transcript',
          confirmedTurnIndex: existingSend.confirmed_turn_index,
          releaseLock: true,
        });
        return { enqueued: false, reason: 'ALREADY_CONFIRMED_IN_TRANSCRIPT', idempotencyKey: expectedIdempKey };
      }
      return {
        enqueued: false,
        reason: `AMBIGUOUS_SEND_REQUIRES_RECONCILE: status=${existingSend.status}`,
        idempotencyKey: expectedIdempKey,
      };
    }

    const verificationOutcome = taskRow.verification_result_json
      ? JSON.parse(taskRow.verification_result_json)
      : null;

    const payloadText = formatPilotResultForRoom({
      projectConfig: this.projectConfig,
      taskRow,
      planRow,
      executorOutcome,
      verificationOutcome,
      fsDiff,
      idempotencyTag,
      marker,
    });

    const cmdId = `cmd_send_pilot_${this.idFactory()}`;
    this.ledger.enqueueCommand({
      cmdId,
      action: 'SEND_ONCE_WITH_RECONCILE',
      mode: ACTION_TO_MODE.SEND_ONCE_WITH_RECONCILE,
      runId: taskRow.run_id,
      kind,
      turnSeq,
      payloadText,
      marker,
      idempotencyTag,
      allowDomFocusFallback: false,
      ...(hasTargetedRoom
        ? {
            targetProjectUrlId: cleanProjectUrlId || null,
            targetRoomId: cleanRoomId || null,
          }
        : {}),
    });

    const updatedTask = this.ledger.attachPilotDeliveryQueued({
      taskId: taskRow.task_id,
      cmdId,
      idempotencyKey: expectedIdempKey,
    });

    return {
      enqueued: true,
      cmdId,
      idempotencyKey: expectedIdempKey,
      idempotencyTag,
      marker,
      task: updatedTask,
    };
  }

  /**
   * Processes one finalized room snapshot through strict fail-closed state transitions:
   * - reconciles pending/ambiguous sends and delivery settlement;
   * - enforces single active task lock (`active_lock = 1`);
   * - parses GPT `<<<BRIDGE_AUDIT>>>` verdicts (`PASS` -> `completed_verified`, `REVISION_REQUIRED` -> `audited_needs_revision`);
   * - pauses while a delivered task still awaits GPT audit (`AWAITING_GPT_AUDIT`);
   * - registers initial or linked revision plans (`<<<BRIDGE_PLAN>>>`);
   * - requires explicit human `APPROVE PLAN ...` before invoking executor (with `dangerouslySkipPermissions` defaulting false).
   */
  async processSnapshot({ snapshot, runId = `PILOT-${this.idFactory()}` }) {
    const outgoingForRoom =
      typeof this.ledger.getConfirmedOutgoingPayloadsForRoom === 'function'
        ? this.ledger.getConfirmedOutgoingPayloadsForRoom(this.projectConfig.chatgptRoomId)
        : this.ledger.getOutgoingSendsForRoom(this.projectConfig.chatgptRoomId);
    const normResult = normalizeCollapsedOutgoingSnapshot(snapshot, {
      roomId: this.projectConfig.chatgptRoomId,
      outgoingSends: outgoingForRoom,
    });
    const effectiveSnapshot = normResult.snapshot;
    if (normResult.normalized) {
      this.ledger.logEvent(
        'PILOT_SNAPSHOT_NORMALIZED_COLLAPSED_OUTGOING',
        normResult.normalization,
        { runId, roomId: String(this.projectConfig.chatgptRoomId || '').toLowerCase() }
      );
    }

    const recState = this.reconcileActiveTasksAndSends({ latestSnapshot: effectiveSnapshot });
    const active = recState.activeTask;

    if (active) {
      if (active.status === 'executor_completed' || active.status === 'executor_failed') {
        const deliv = this.enqueueDeliveryIfReady(active);
        return {
          outcome: deliv.enqueued ? 'RESULT_DELIVERY_QUEUED' : 'DELIVERY_DEFERRED_LOCK_HELD',
          activeTask: this.ledger.getActivePilotTask(this.projectConfig.projectId),
          reconciledSends: recState.reconciledSends,
          delivery: deliv,
          snapshotNormalization: normResult.normalization,
        };
      }
      return {
        outcome: 'BLOCKED_ONE_ACTIVE_TASK_IN_PROGRESS',
        activeTask: active,
        reconciledSends: recState.reconciledSends,
        snapshotNormalization: normResult.normalization,
      };
    }

    if (!isUsableSnapshot(effectiveSnapshot)) {
      return {
        outcome: 'SNAPSHOT_INVALID',
        error: effectiveSnapshot?.error || 'SNAPSHOT_NOT_OK',
        reconciledSends: recState.reconciledSends,
        snapshotNormalization: normResult.normalization,
      };
    }

    if (effectiveSnapshot.isFinalSnapshot === false || isSnapshotStreamingOrChanging(effectiveSnapshot)) {
      return {
        outcome: 'WAITING_SNAPSHOT_INCOMPLETE',
        diagnosisCategory: effectiveSnapshot.diagnosisCategory || null,
        incompleteReasons: effectiveSnapshot.incompleteReasons || [],
        reconciledSends: recState.reconciledSends,
        snapshotNormalization: normResult.normalization,
      };
    }

    // 1. Evaluate GPT audit verdicts against any task currently awaiting audit
    const auditScan = extractStructuredAuditsFromSnapshot(effectiveSnapshot, this.projectConfig);
    const auditEvents = [];
    let pendingAuditTask = this.ledger.getPendingAuditTask(this.projectConfig.projectId);
    if (pendingAuditTask && auditScan.ok && auditScan.audits.length > 0) {
      for (const aud of auditScan.audits) {
        if (aud.task_id !== pendingAuditTask.task_id) continue;
        const recAudit = this.ledger.recordPilotAuditOutcome({
          taskId: aud.task_id,
          planId: aud.plan_id,
          auditTurnIndex: aud.turnIndex,
          auditTextSha256: aud.turnTextSha256,
          verdict: aud.verdict,
          summary: aud.summary,
          blockingIssues: aud.blocking_issues,
          auditObj: aud,
        });
        auditEvents.push({ ...recAudit, auditObj: aud });
        if (recAudit.ok) {
          pendingAuditTask = this.ledger.getPendingAuditTask(this.projectConfig.projectId);
          break;
        }
      }
    }

    if (pendingAuditTask) {
      return {
        outcome: 'AWAITING_GPT_AUDIT',
        pendingAuditTask,
        auditEvents,
        rejectedAuditBlocks: auditScan.rejectedBlocks || [],
        reconciledSends: recState.reconciledSends,
        snapshotNormalization: normResult.normalization,
      };
    }

    // 2. Register initial or revision plans from finalized assistant turns with scope decision metadata
    const planScan = extractStructuredPlansFromSnapshot(effectiveSnapshot, this.projectConfig);
    if (!planScan.ok) {
      return {
        outcome: 'PLAN_SCAN_REJECTED',
        reason: planScan.reason,
        reconciledSends: recState.reconciledSends,
        snapshotNormalization: normResult.normalization,
      };
    }

    const registeredNow = [];
    const rejectedPlanRegistrations = [];
    for (const p of planScan.plans) {
      let scopeDecision = null;
      let scopeReasons = null;
      if (p.parent_task_id) {
        const pTask = this.ledger.getPilotTask(p.parent_task_id);
        const pPlan = pTask ? this.ledger.getPilotPlan(p.parent_plan_id || pTask.plan_id) : null;
        const rootPlan = pTask ? this.ledger.getPilotPlan(this.ledger.masterTask(pTask).plan_id) : null;
        const matchedAudit = auditEvents.find((a) => a?.ok && a.task?.task_id === pTask?.task_id)?.auditObj || null;
        const scopeEval = evaluateRevisionWithinApprovedScope({
          rootPlan,
          parentPlan: pPlan,
          parentTask: pTask,
          auditRow: matchedAudit,
          revisionPlan: p,
          projectConfig: this.projectConfig,
        });
        scopeDecision = scopeEval.decision;
        scopeReasons = scopeEval.reasons;
      }

      const reg = this.ledger.registerPilotPlan({
        planId: p.plan_id,
        projectId: p.project_id,
        roomId: this.projectConfig.chatgptRoomId,
        projectUrlId: this.projectConfig.chatgptProjectUrlId,
        runId,
        turnIndex: p.turnIndex,
        messageId: p.messageId,
        turnTextSha256: p.turnTextSha256,
        planSha256: p.planSha256,
        goalText: p.goal,
        planJson: p,
        parentTaskId: p.parent_task_id || null,
        parentPlanId: p.parent_plan_id || null,
        revisionScope: p.revision_scope || null,
        scopeDecision,
        scopeReasons,
      });
      if (reg.inserted) registeredNow.push(reg.plan);
      else if (reg.conflict) rejectedPlanRegistrations.push({ planId: p.plan_id, reason: reg.reason });
    }

    const allPlans = this.ledger.listPilotPlans({ projectId: this.projectConfig.projectId });
    const approval = parseExplicitHumanApproval(effectiveSnapshot, {
      registeredPlans: allPlans,
      outgoingSends: outgoingForRoom,
    });

    // 3. Explicit human approval triggers initial execution OR explicitly approved scope expansion/clarification
    if (approval.approved) {
      const taskId = `task_${this.idFactory()}`;
      const fsBefore = captureDirectoryManifest(this.projectConfig.projectDir);
      const parentTask = approval.plan?.parent_task_id ? this.ledger.getPilotTask(approval.plan.parent_task_id) : null;
      const rootPlanId =
        this.ledger.masterTask(parentTask)?.plan_id || approval.planId;
      const cycleSeq = parentTask ? Number(parentTask.cycle_seq || 1) + 1 : 1;
      const promptText = buildPilotExecutorPrompt({
        projectConfig: this.projectConfig,
        planRow: approval.plan,
        taskRow: {
          task_id: taskId,
          approval_turn_index: approval.approvalTurnIndex,
          root_plan_id: rootPlanId,
          parent_task_id: approval.plan?.parent_task_id || null,
          cycle_seq: cycleSeq,
          authorization_source: 'explicit_human_approval',
        },
        parentTask,
      });
      const promptSha = sha256(promptText);

      const authTask = this.ledger.approveAndCreatePilotTask({
        taskId,
        planId: approval.planId,
        planSha256: approval.planSha256,
        projectId: this.projectConfig.projectId,
        roomId: this.projectConfig.chatgptRoomId,
        projectUrlId: this.projectConfig.chatgptProjectUrlId,
        approvalTurnIndex: approval.approvalTurnIndex,
        currentPlanTurnIndex: approval.planTurnIndex,
        approvalTextSha256: approval.approvalTextSha256,
        runId,
        executorKind: this.projectConfig.executor?.kind || 'agy_cli_print',
        executorPromptSha256: promptSha,
        fsBefore,
      });

      if (!authTask.ok) {
        return {
          outcome: 'TASK_AUTHORIZATION_REFUSED',
          reason: authTask.reason,
          activeTask: authTask.activeTask || null,
          pendingAuditTask: authTask.pendingAuditTask || null,
          reconciledSends: recState.reconciledSends,
          snapshotNormalization: normResult.normalization,
        };
      }

      const execRes = await this._executeAuthorizedTask({
        taskId,
        promptText,
        promptSha,
        fsBefore,
        recState,
      });
      return {
        ...execRes,
        snapshotNormalization: normResult.normalization,
      };
    }

    // 4. Evaluated technical revisions after REVISION_REQUIRED:
    // Initial approval already covers implementation, testing, and in-scope fixes without new approval.
    // Goal/dir/external/deploy/capability changes require NEW_APPROVAL_REQUIRED; uncertain scope requires CLARIFICATION_REQUIRED.
    const pendingRevisionParent = this.ledger.getLatestAuditedRevisionTask(this.projectConfig.projectId);
    if (pendingRevisionParent) {
      const candidateRevPlans = allPlans.filter(
        (p) => p.status === 'registered' && p.parent_task_id === pendingRevisionParent.task_id
      );

      if (candidateRevPlans.length > 1) {
        return {
          outcome: 'AWAITING_SCOPE_CLARIFICATION',
          scopeDecision: 'CLARIFICATION_REQUIRED',
          scopeReasons: ['AMBIGUOUS_MULTIPLE_REVISION_PLANS_FOR_PARENT'],
          parentTaskId: pendingRevisionParent.task_id,
          pendingPlans: candidateRevPlans.map((p) => ({
            planId: p.plan_id,
            shortHash: p.plan_sha256.slice(0, 12),
            turnIndex: p.turn_index,
          })),
          rejectedPlanRegistrations,
          reconciledSends: recState.reconciledSends,
        };
      }

      if (candidateRevPlans.length === 1) {
        const revPlanRow = candidateRevPlans[0];
        let revPlanParsed = {};
        try {
          revPlanParsed = revPlanRow.plan_json ? JSON.parse(revPlanRow.plan_json) : {};
        } catch {
          revPlanParsed = {};
        }
        const revisionObj = {
          ...revPlanParsed,
          plan_id: revPlanRow.plan_id,
          project_id: revPlanRow.project_id,
          goal: revPlanParsed.goal || revPlanRow.goal_text,
          parent_task_id: revPlanRow.parent_task_id,
          parent_plan_id: revPlanRow.parent_plan_id,
          revision_scope: revPlanRow.revision_scope,
          turnIndex: revPlanRow.turn_index,
        };
        const parentPlan = this.ledger.getPilotPlan(revPlanRow.parent_plan_id || pendingRevisionParent.plan_id);
        const rootPlan = this.ledger.getPilotPlan(this.ledger.masterTask(pendingRevisionParent).plan_id);
        const matchedAudit =
          auditEvents.find((a) => a?.ok && a.task?.task_id === pendingRevisionParent.task_id)?.auditObj || null;

        const scopeEval = evaluateRevisionWithinApprovedScope({
          rootPlan,
          parentPlan,
          parentTask: pendingRevisionParent,
          auditRow: matchedAudit,
          revisionPlan: revisionObj,
          projectConfig: this.projectConfig,
        });

        // A policy update cannot grant an already requested approval.
        if (scopeEval.decision === 'AUTO_REVISE_WITHIN_ROOT_SCOPE' &&
            revPlanRow.scope_decision === 'NEW_APPROVAL_REQUIRED') {
          return {outcome:'AWAITING_NEW_APPROVAL_FOR_SCOPE_CHANGE', planId:revPlanRow.plan_id,
            scopeReasons:['PRESERVE_REQUESTED_HUMAN_APPROVAL']};
        }
        if (scopeEval.decision === 'AUTO_REVISE_WITHIN_ROOT_SCOPE') {
          const previous = pendingRevisionParent.parent_task_id && this.ledger.getPilotTask(pendingRevisionParent.parent_task_id);
          if (repeatedFailure(pendingRevisionParent, previous)) {
            return {outcome:'AUDIT_TEKNIS', reason:'REPEATED_FAILURE_WITHOUT_FILE_PROGRESS',
              parentTaskId:pendingRevisionParent.task_id};
          }
          const taskId = `task_${this.idFactory()}`;
          const fsBefore = captureDirectoryManifest(this.projectConfig.projectDir);
          const rootApprovalTurn =
            rootPlan?.approved_by_turn_index !== null && rootPlan?.approved_by_turn_index !== undefined
              ? Number(rootPlan.approved_by_turn_index)
              : Number(pendingRevisionParent.approval_turn_index);
          const promptText = buildPilotExecutorPrompt({
            projectConfig: this.projectConfig,
            planRow: revPlanRow,
            taskRow: {
              task_id: taskId,
              approval_turn_index: rootApprovalTurn,
              root_plan_id: rootPlan?.plan_id || revPlanRow.root_plan_id,
              parent_task_id: pendingRevisionParent.task_id,
              cycle_seq: Number(pendingRevisionParent.cycle_seq || 1) + 1,
              authorization_source: 'root_approval_scoped_revision',
            },
            parentTask: pendingRevisionParent,
          });
          const promptSha = sha256(promptText);

          const authRev = this.ledger.authorizeScopedRevisionTask({
            taskId,
            planId: revPlanRow.plan_id,
            planSha256: revPlanRow.plan_sha256,
            projectId: this.projectConfig.projectId,
            roomId: this.projectConfig.chatgptRoomId,
            projectUrlId: this.projectConfig.chatgptProjectUrlId,
            runId,
            executorKind: this.projectConfig.executor?.kind || 'agy_cli_print',
            executorPromptSha256: promptSha,
            fsBefore,
            scopeDecision: scopeEval.decision,
            scopeReasons: scopeEval.reasons,
          });

          if (!authRev.ok) {
            return {
              outcome: 'TASK_AUTHORIZATION_REFUSED',
              reason: authRev.reason,
              activeTask: authRev.activeTask || null,
              pendingAuditTask: authRev.pendingAuditTask || null,
              reconciledSends: recState.reconciledSends,
            };
          }

          return this._executeAuthorizedTask({
            taskId,
            promptText,
            promptSha,
            fsBefore,
            recState,
            scopeEvaluation: scopeEval,
          });
        }

        const pendingRevList = [
          {
            planId: revPlanRow.plan_id,
            shortHash: revPlanRow.plan_sha256.slice(0, 12),
            turnIndex: revPlanRow.turn_index,
            parentTaskId: pendingRevisionParent.task_id,
            rootPlanId: rootPlan?.plan_id || revPlanRow.root_plan_id || null,
            scopeDecision: scopeEval.decision,
            scopeReasons: scopeEval.reasons,
          },
        ];

        return {
          outcome:
            scopeEval.decision === 'NEW_APPROVAL_REQUIRED'
              ? 'AWAITING_NEW_APPROVAL_FOR_SCOPE_CHANGE'
              : 'AWAITING_SCOPE_CLARIFICATION',
          scopeDecision: scopeEval.decision,
          scopeReasons: scopeEval.reasons,
          scopeEvidence: scopeEval.evidence,
          planId: revPlanRow.plan_id,
          shortHash: revPlanRow.plan_sha256.slice(0, 12),
          parentTaskId: pendingRevisionParent.task_id,
          rootPlanId: rootPlan?.plan_id || revPlanRow.root_plan_id || null,
          auditEvents,
          registeredNewPlans: registeredNow.map((p) => ({
            planId: p.plan_id,
            planSha256: p.plan_sha256,
            parentTaskId: p.parent_task_id || null,
            rootPlanId: p.root_plan_id || p.plan_id,
            scopeDecision: p.scope_decision || null,
          })),
          pendingPlans: pendingRevList,
          rejectedPlanBlocks: planScan.rejectedBlocks,
          rejectedPlanRegistrations,
          approvalCheck: approval,
          reconciledSends: recState.reconciledSends,
        };
      }

      return {
        outcome: 'AWAITING_REVISION_PLAN_OR_CLARIFICATION',
        parentTaskId: pendingRevisionParent.task_id,
        auditVerdict: pendingRevisionParent.audit_verdict,
        auditEvents,
        rejectedPlanBlocks: planScan.rejectedBlocks,
        rejectedPlanRegistrations,
        reconciledSends: recState.reconciledSends,
      };
    }

    const latestVerifiedAudit = auditEvents.find((a) => a?.ok && a.task?.status === 'completed_verified');
    const roomId = this.projectConfig.chatgptRoomId;
    const last = latestVerifiedAudit?.task ?? this.ledger.listPilotTasks?.({projectId:this.projectConfig.projectId})
      ?.find(t=>t.room_id===roomId && t.project_url_id===this.projectConfig.chatgptProjectUrlId);
    const outcome = roomOutcome(allPlans, last, roomId);
    return {
      outcome,
      verifiedTask: latestVerifiedAudit?.task ?? null,
      auditEvents,
      registeredNewPlans: registeredNow.map((p) => ({
        planId: p.plan_id,
        planSha256: p.plan_sha256,
        parentTaskId: p.parent_task_id || null,
        rootPlanId: p.root_plan_id || p.plan_id,
        scopeDecision: p.scope_decision || null,
      })),
      pendingPlans: allPlans
        .filter((p) => p.status === 'registered')
        .map((p) => ({
          planId: p.plan_id,
          shortHash: p.plan_sha256.slice(0, 12),
          turnIndex: p.turn_index,
          parentTaskId: p.parent_task_id || null,
          rootPlanId: p.root_plan_id || p.plan_id,
          scopeDecision: p.scope_decision || null,
        })),
      rejectedPlanBlocks: planScan.rejectedBlocks,
      rejectedPlanRegistrations,
      approvalCheck: approval,
      reconciledSends: recState.reconciledSends,
      snapshotNormalization: normResult.normalization,
    };
  }

  async _executeAuthorizedTask({ taskId, promptText, promptSha, fsBefore, recState, scopeEvaluation = null }) {
    const isAccountRoomsMode =
      this.projectConfig?.bridgeMode === 'account_rooms' ||
      this.allowedRoom?.bridgeMode === 'account_rooms';
    const execCfg = this.projectConfig.executor || {};
    let expectedConversationId = execCfg.conversationId || null;
    const accountUserId = this.projectConfig.userId || this.allowedRoom?.userId || null;
    const accountProjectId = this.projectConfig.projectId || null;
    const accountRoomId = this.projectConfig.chatgptRoomId || null;
    const accountSessionFilePath = this.projectConfig.accountSessionFilePath || null;

    let execOutcome;
    try {
      if (isAccountRoomsMode) {
        bootstrapAgentsFromBase({
          projectDir: this.projectConfig.projectDir,
          baseAgentsDir: this.projectConfig.baseAgentsDir || null,
        });
        const agentsMdPath = path.join(this.projectConfig.projectDir, '.agents', 'AGENTS.md');
        if (!fs.existsSync(agentsMdPath)) {
          throw new Error(`ACCOUNT_AGENTS_MD_REQUIRED: missing ${agentsMdPath}`);
        }
        const sessionState = loadAccountSession({
          projectDir: this.projectConfig.projectDir,
          userId: accountUserId,
          projectId: accountProjectId,
          roomId: accountRoomId,
          sessionFilePath: accountSessionFilePath,
        });
        if (sessionState.conversationId) {
          expectedConversationId = sessionState.conversationId;
        }
      }

      execOutcome = await this.executorRunner({
        binaryPath: execCfg.binaryPath,
        projectDir: this.projectConfig.projectDir,
        promptText,
        executionMode: execCfg.executionMode || 'accept-edits',
        sandbox: execCfg.sandbox !== false,
        printTimeoutSec: executorTimeoutSeconds(execCfg),
        dangerouslySkipPermissions: execCfg.dangerouslySkipPermissions === true,
        allowDangerousBypass: Boolean(execCfg.allowDangerousBypass === true),
        disableSlashCommands: execCfg.disableSlashCommands !== false,
        conversationId: expectedConversationId,
        model: execCfg.model || DEFAULT_ACCOUNT_MODEL,
        effort: execCfg.effort || DEFAULT_ACCOUNT_EFFORT,
      });
    } catch (err) {
      execOutcome = {
        ok: false,
        exitCode: null,
        status: 'EXECUTOR_EXCEPTION',
        conversationId: null,
        response: null,
        error: String(err?.message || err),
      };
    }

    if (isAccountRoomsMode) {
      const convCheck = verifyOrPersistConversationId({
        projectDir: this.projectConfig.projectDir,
        userId: accountUserId,
        projectId: accountProjectId,
        roomId: accountRoomId,
        expectedConversationId,
        returnedConversationId: execOutcome?.conversationId || null,
        sessionFilePath: accountSessionFilePath,
      });
      if (!convCheck.ok) {
        execOutcome = {
          ...execOutcome,
          ok: false,
          status: convCheck.status,
          conversationId: convCheck.conversationId,
          error: convCheck.error,
        };
      }
    }

    const fsAfter = captureDirectoryManifest(this.projectConfig.projectDir);
    const fsDiff = diffDirectoryManifests(fsBefore, fsAfter);
    const recordedTask = this.ledger.recordPilotExecutorOutcome({
      taskId,
      ok: Boolean(execOutcome?.ok),
      conversationId: execOutcome?.conversationId || null,
      promptSha256: promptSha,
      executorResult: {
        ...execOutcome,
        fsDiff,
      },
      error: execOutcome?.error || null,
      fsBefore,
      fsAfter,
    });

    let verifyOutcome;
    if (execOutcome?.ok) {
      try {
        const verCfg = this.projectConfig.verifier || {};
        const taskRow = typeof this.ledger?.getPilotTask === 'function' ? this.ledger.getPilotTask(taskId) : null;
        const planRow = taskRow?.plan_id && typeof this.ledger?.getPilotPlan === 'function'
          ? this.ledger.getPilotPlan(taskRow.plan_id)
          : null;
        let approvedPlan = null;
        if (planRow?.plan_json) {
          try {
            approvedPlan = typeof planRow.plan_json === 'string' ? JSON.parse(planRow.plan_json) : planRow.plan_json;
          } catch {
            approvedPlan = null;
          }
        }
        verifyOutcome = await this.verifierRunner({
          projectDir: this.projectConfig.projectDir,
          nodeExecutablePath: verCfg.nodeExecutablePath || process.execPath,
          timeoutMs: verCfg.timeoutMs || 15000,
          maxOutputBytes: verCfg.maxOutputBytes || 65536,
          approvedPlan,
          accountMode: this.projectConfig.bridgeMode === 'account_rooms',
        });
      } catch (err) {
        verifyOutcome = {
          runnerKind: 'bridge_node_verifier',
          verificationStatus: 'failed',
          verificationOk: false,
          error: String(err?.message || err),
        };
      }
    } else {
      verifyOutcome = {
        runnerKind: 'bridge_node_verifier',
        verificationStatus: 'skipped_executor_failed',
        verificationOk: false,
        reason: execOutcome?.error || 'EXECUTOR_FAILED_OR_DENIED_ACTIONS',
      };
    }

    const verifiedTask = this.ledger.recordPilotVerificationOutcome({
      taskId,
      verificationStatus: verifyOutcome.verificationStatus,
      verificationOk: Boolean(verifyOutcome.verificationOk),
      verificationResult: verifyOutcome,
    });

    const deliv = this.enqueueDeliveryIfReady(verifiedTask);
    return {
      outcome: deliv.enqueued ? 'EXECUTED_AND_DELIVERY_QUEUED' : 'EXECUTED_DELIVERY_DEFERRED',
      task: this.ledger.getPilotTask(taskId),
      executorOutcome: execOutcome,
      verificationOutcome: verifyOutcome,
      fsDiff,
      delivery: deliv,
      scopeEvaluation,
      reconciledSends: recState.reconciledSends,
    };
  }
}
