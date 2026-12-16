import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeExecutorProjectDir, captureDirectoryManifest } from './executor_adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CALC_LOGIC_HARNESS_PATH = path.join(__dirname, 'calc_logic_harness.mjs');

export const RUNNER_SECURITY_NOTE =
  'Runner host BUKAN isolasi OS: proses node.exe yang menjalankan berkas JS proyek tetap berjalan sebagai proses pengguna OS tanpa AppContainer/container. Allowlist executable Node bukan sandbox.';

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'OS',
  'LANG',
  'LC_ALL',
]);

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_OUTPUT_BYTES = 65536;

/**
 * Validates the Node executable explicitly by absolute path and exact executable basename.
 */
export function verifyNodeExecutablePath(candidatePath = process.execPath) {
  const raw = String(candidatePath || '').trim();
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error(`RUNNER_INVALID_NODE_EXECUTABLE: must be an absolute path (got ${raw || 'empty'})`);
  }
  const resolved = path.resolve(raw);
  const base = path.basename(resolved).toLowerCase();
  if (base !== 'node.exe' && base !== 'node') {
    throw new Error(`RUNNER_INVALID_NODE_EXECUTABLE: unexpected executable basename (${base})`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`RUNNER_NODE_EXECUTABLE_NOT_FOUND: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`RUNNER_NODE_EXECUTABLE_NOT_FILE: ${resolved}`);
  }
  return resolved;
}

/**
 * Builds a minimal clean environment for the verification runner,
 * stripping ALL NODE_* (e.g. NODE_OPTIONS, NODE_PATH) and ANTIGRAVITY* variables.
 */
export function buildCleanNodeRunnerEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (upper.startsWith('NODE_') || upper.startsWith('ANTIGRAVITY') || upper.startsWith('UV_')) {
      continue;
    }
    if (SAFE_ENV_ALLOWLIST.has(upper)) {
      clean[k] = v;
    }
  }
  return clean;
}

function appendBounded(state, chunk, maxBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  if (state.bytes >= maxBytes) {
    state.truncated = true;
    return;
  }
  const remaining = maxBytes - state.bytes;
  if (buf.length <= remaining) {
    state.chunks.push(buf);
    state.bytes += buf.length;
  } else {
    state.chunks.push(buf.subarray(0, remaining));
    state.bytes += remaining;
    state.truncated = true;
  }
}

export async function runBoundedNodeProcess({
  nodeExecutablePath = process.execPath,
  args,
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spawnFn = spawn,
}) {
  const verifiedNode = verifyNodeExecutablePath(nodeExecutablePath);
  const safeCwd = assertSafeExecutorProjectDir(cwd);
  if (!fs.existsSync(safeCwd) || !fs.statSync(safeCwd).isDirectory()) {
    throw new Error(`RUNNER_PROJECT_DIR_MISSING: ${safeCwd}`);
  }
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('RUNNER_ARGS_ARRAY_REQUIRED');
  }
  const cleanArgs = args.map((a) => String(a));
  const boundedTimeoutMs = Math.max(200, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const boundedMaxBytes = Math.max(256, Number(maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const outState = { chunks: [], bytes: 0, truncated: false };
    const errState = { chunks: [], bytes: 0, truncated: false };
    let timedOut = false;
    let settled = false;
    let killFollowupTimer = null;

    const child = spawnFn(verifiedNode, cleanArgs, {
      cwd: safeCwd,
      env: buildCleanNodeRunnerEnv(process.env),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killFollowupTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 250);
    }, boundedTimeoutMs);

    child.stdout?.on('data', (chunk) => appendBounded(outState, chunk, boundedMaxBytes));
    child.stderr?.on('data', (chunk) => appendBounded(errState, chunk, boundedMaxBytes));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killFollowupTimer) clearTimeout(killFollowupTimer);
      resolve({
        ok: false,
        nodeExecutablePath: verifiedNode,
        args: cleanArgs,
        exitCode: null,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(outState.chunks).toString('utf8'),
        stderr: Buffer.concat(errState.chunks).toString('utf8') || String(err?.message || err),
        stdoutTruncated: outState.truncated,
        stderrTruncated: errState.truncated,
        error: String(err?.message || err),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killFollowupTimer) clearTimeout(killFollowupTimer);
      const stdout = Buffer.concat(outState.chunks).toString('utf8');
      const stderr = Buffer.concat(errState.chunks).toString('utf8');
      resolve({
        ok: Boolean(!timedOut && code === 0),
        nodeExecutablePath: verifiedNode,
        args: cleanArgs,
        exitCode: code,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        stdoutTruncated: outState.truncated,
        stderrTruncated: errState.truncated,
        error: timedOut ? `RUNNER_TIMEOUT_EXCEEDED_${boundedTimeoutMs}MS` : code === 0 ? null : `RUNNER_EXIT_${code}`,
      });
    });
  });
}

function inspectStaticUiBundle(safeDir, fileRelPaths, testFiles) {
  const issues = [];
  const hasIndexHtml = fileRelPaths.includes('index.html');
  if (!hasIndexHtml) {
    issues.push('MISSING_INDEX_HTML');
  }

  const forbiddenNetRe = /https?:\/\/|wss?:\/\/|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/i;
  for (const rel of fileRelPaths) {
    if (!/\.(?:html?|css|m?js|cjs)$/i.test(rel)) continue;
    const raw = fs.readFileSync(path.join(safeDir, rel), 'utf8');
    // Diagnostic assertion messages in tests are not application network calls.
    const netMatch = testFiles.includes(rel)
      ? raw.match(/https?:\/\/|wss?:\/\/|\bfetch\s*\(|\b(?:new\s+)?(?:XMLHttpRequest|WebSocket)\s*\(/i)
      : raw.match(forbiddenNetRe);
    if (netMatch) {
      issues.push(`EXTERNAL_OR_NETWORK_REF_IN_${rel}:${netMatch[0]}`);
    }
  }

  const linkedAssets = [];
  if (hasIndexHtml) {
    const html = fs.readFileSync(path.join(safeDir, 'index.html'), 'utf8');
    const attrMatches = html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi);
    for (const m of attrMatches) {
      const ref = String(m[1] || '').trim();
      if (!ref || ref.startsWith('#') || ref.startsWith('data:')) continue;
      if (/^(?:https?:|\/\/)/i.test(ref)) {
        issues.push(`EXTERNAL_HTML_ASSET:${ref}`);
        continue;
      }
      const cleanRel = ref.split('?')[0].split('#')[0].replace(/\\/g, '/').replace(/^\.\//, '');
      if (cleanRel.includes('..') || path.isAbsolute(cleanRel)) {
        issues.push(`UNSAFE_HTML_ASSET_PATH:${ref}`);
        continue;
      }
      const assetAbs = path.join(safeDir, cleanRel);
      const exists = fs.existsSync(assetAbs) && fs.statSync(assetAbs).isFile();
      linkedAssets.push({ ref, resolvedRel: cleanRel, exists });
      if (!exists) {
        issues.push(`MISSING_HTML_LINKED_ASSET:${ref}`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    hasIndexHtml,
    linkedAssets,
    issues,
  };
}

function parseJsonFromLastLine(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue
      }
    }
    return null;
  }
}

/**
 * Bridge-controlled verification runner (Option A):
 * Runs node --check, static offline asset checks, Bridge's independent logic harness against calc_logic.mjs,
 * and optional supplemental executor test_calc.mjs — without ever executing free-form GPT/executor shell commands.
 */
export async function runPilotProjectVerification({
  projectDir,
  nodeExecutablePath = process.execPath,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  harnessPath = CALC_LOGIC_HARNESS_PATH,
  spawnFn = spawn,
  approvedPlan = null,
  accountMode = false,
}) {
  const safeDir = assertSafeExecutorProjectDir(projectDir);
  const verifiedNode = verifyNodeExecutablePath(nodeExecutablePath);
  const manifest = captureDirectoryManifest(safeDir);
  const fileRelPaths = Object.keys(manifest.files || {}).sort();

  const syntaxChecks = [];
  let anyTimeout = false;

  for (const rel of fileRelPaths) {
    if (!/\.(?:m?js|cjs)$/i.test(rel)) continue;
    const res = await runBoundedNodeProcess({
      nodeExecutablePath: verifiedNode,
      args: ['--check', rel],
      cwd: safeDir,
      timeoutMs,
      maxOutputBytes,
      spawnFn,
    });
    if (res.timedOut) anyTimeout = true;
    syntaxChecks.push({
      file: rel,
      sha256: manifest.files[rel]?.sha256 || null,
      ok: res.ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      stderr: res.stderr || null,
    });
  }

  const isAccountPlan = Boolean(accountMode || (approvedPlan && !fileRelPaths.includes('calc_logic.mjs')));
  if (isAccountPlan && !approvedPlan) throw Error('ACCOUNT_APPROVED_PLAN_MISSING');
  const testFiles = isAccountPlan ? fileRelPaths.filter(f => /^tests\/[\w.-]+\.test\.[cm]?js$/.test(f) &&
    approvedPlan.files?.includes(f)) : [];
  const staticUiChecks = inspectStaticUiBundle(safeDir, fileRelPaths, testFiles);
  const hasCalcLogic = !isAccountPlan && fileRelPaths.includes('calc_logic.mjs');

  let bridgeLogicTests = {
    executed: false,
    contractOk: false,
    ok: false,
    reason: isAccountPlan ? 'LEGACY_HARNESS_NOT_APPLICABLE' : hasCalcLogic ? null : 'MISSING_CONTRACT_FILE_CALC_LOGIC_MJS',
    passedCount: 0,
    totalCount: 0,
    tests: [],
    exitCode: null,
    timedOut: false,
    stdout: '',
    stderr: '',
  };

  if (hasCalcLogic) {
    const logicTargetAbs = path.join(safeDir, 'calc_logic.mjs');
    const harnessOutputCap = Math.max(Number(maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES, 16384);
    const harnessRes = await runBoundedNodeProcess({
      nodeExecutablePath: verifiedNode,
      args: [harnessPath, logicTargetAbs],
      cwd: safeDir,
      timeoutMs,
      maxOutputBytes: harnessOutputCap,
      spawnFn,
    });
    if (harnessRes.timedOut) anyTimeout = true;
    const parsedHarness = parseJsonFromLastLine(harnessRes.stdout);
    bridgeLogicTests = {
      executed: true,
      contractOk: Boolean(parsedHarness?.contractOk),
      contractExplicitMissing: Boolean(harnessRes.exitCode === 2 || (parsedHarness && parsedHarness.contractOk === false)),
      ok: Boolean(harnessRes.ok && parsedHarness?.contractOk && parsedHarness?.ok),
      reason:
        parsedHarness?.reason ||
        (harnessRes.stdoutTruncated ? 'HARNESS_OUTPUT_TRUNCATED' : harnessRes.error) ||
        null,
      passedCount: Number(parsedHarness?.passedCount || 0),
      totalCount: Number(parsedHarness?.totalCount || 0),
      tests: Array.isArray(parsedHarness?.tests) ? parsedHarness.tests : [],
      exitCode: harnessRes.exitCode,
      timedOut: harnessRes.timedOut,
      durationMs: harnessRes.durationMs,
      stdout: harnessRes.stdout,
      stderr: harnessRes.stderr,
      stdoutTruncated: harnessRes.stdoutTruncated,
      stderrTruncated: harnessRes.stderrTruncated,
    };
  }

  let executorSupplementalTests = {
    present: false,
    supplementalOnly: true,
    ok: true,
    exitCode: null,
    timedOut: false,
    stdout: '',
    stderr: '',
  };

  if (!isAccountPlan && fileRelPaths.includes('test_calc.mjs')) {
    const execTestRes = await runBoundedNodeProcess({
      nodeExecutablePath: verifiedNode,
      args: ['test_calc.mjs'],
      cwd: safeDir,
      timeoutMs,
      maxOutputBytes,
      spawnFn,
    });
    if (execTestRes.timedOut) anyTimeout = true;
    executorSupplementalTests = {
      present: true,
      supplementalOnly: true,
      ok: execTestRes.ok,
      exitCode: execTestRes.exitCode,
      timedOut: execTestRes.timedOut,
      durationMs: execTestRes.durationMs,
      stdout: execTestRes.stdout,
      stderr: execTestRes.stderr,
      stdoutTruncated: execTestRes.stdoutTruncated,
      stderrTruncated: execTestRes.stderrTruncated,
      error: execTestRes.error,
    };
  }

  const allSyntaxOk = syntaxChecks.every((s) => s.ok);
  const supplementalOk = !executorSupplementalTests.present || executorSupplementalTests.ok;
  const nodeTests = [];
  for (const file of testFiles) {
    const full = path.join(safeDir,file);
    if (fs.realpathSync(full) !== full) throw Error('TEST_PATH_REDIRECTED');
    const result = await runBoundedNodeProcess({nodeExecutablePath:verifiedNode,
      args:['--permission','--allow-fs-read='+safeDir,file],cwd:safeDir,timeoutMs,maxOutputBytes,spawnFn});
    anyTimeout ||= result.timedOut;
    nodeTests.push({file,ok:result.ok,exit:result.exitCode,summary:result.stdout?.slice(-200),error:result.stderr?.slice(0,500)});
  }
  const testsOk = nodeTests.every(t=>t.ok);

  let accountPlanChecks = null;
  if (isAccountPlan) {
    const rawPlannedFiles = Array.isArray(approvedPlan.files)
      ? approvedPlan.files
      : Array.isArray(approvedPlan.plannedFiles)
        ? approvedPlan.plannedFiles
        : [];
    const plannedFileResults = rawPlannedFiles.map((entry) => {
      const rel = typeof entry === 'string' ? entry : String(entry?.path || entry?.file || '');
      const normalized = rel.replace(/\\/g, '/').trim();
      if (!normalized || path.isAbsolute(normalized) || normalized.startsWith('..') || normalized.includes('/../')) {
        return { file: rel, safe: false, exists: false, ok: false, reason: 'UNSAFE_PATH_OUTSIDE_PROJECT' };
      }
      const resolved = path.resolve(safeDir, normalized);
      const relFromRoot = path.relative(safeDir, resolved);
      if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        return { file: rel, safe: false, exists: false, ok: false, reason: 'UNSAFE_PATH_OUTSIDE_PROJECT' };
      }
      const exists = fs.existsSync(resolved);
      return { file: normalized, safe: true, exists, ok: exists, reason: exists ? null : 'MISSING_PLANNED_FILE' };
    });

    const rawChecks = Array.isArray(approvedPlan.checks)
      ? approvedPlan.checks
      : Array.isArray(approvedPlan.verification?.checks)
        ? approvedPlan.verification.checks
        : [];
    const checkResults = rawChecks.map((chk) => {
      const name = typeof chk === 'string' ? chk : String(chk?.name || chk?.type || chk?.kind || '');
      const key = name.trim().toLowerCase();
      if (key === 'node_tests') return {check:name,supported:true,ok:nodeTests.length>0 && testsOk,
        reason:!nodeTests.length?'NO_APPROVED_NODE_TESTS':testsOk?null:'NODE_TEST_FAILED'};
      if (key === 'syntax' || key === 'node_check' || key === 'js_syntax') {
        return { check: name, supported: true, ok: allSyntaxOk, reason: allSyntaxOk ? null : 'SYNTAX_CHECK_FAILED' };
      }
      if (key === 'static_ui' || key === 'static_html' || key === 'offline_assets') {
        return { check: name, supported: true, ok: staticUiChecks.ok, reason: staticUiChecks.ok ? null : 'STATIC_UI_CHECK_FAILED' };
      }
      if (key === 'planned_files' || key === 'files_exist') {
        const filesOk = plannedFileResults.every((f) => f.ok);
        return { check: name, supported: true, ok: filesOk, reason: filesOk ? null : 'PLANNED_FILES_INVALID_OR_MISSING' };
      }
      return { check: name, supported: false, ok: false, status: 'missing_evidence', reason: 'UNSUPPORTED_CHECK_MISSING_EVIDENCE' };
    });

    const allPlannedFilesOk = plannedFileResults.every((f) => f.ok);
    const hasUnsupportedChecks = checkResults.some((c) => !c.supported);
    const allSupportedChecksOk = checkResults.every((c) => c.ok);
    accountPlanChecks = {
      nodeTests,
      plannedFiles: plannedFileResults,
      checks: checkResults,
      allPlannedFilesOk,
      hasUnsupportedChecks,
      allSupportedChecksOk,
    };
  }

  let verificationStatus = 'failed';
  if (anyTimeout) {
    verificationStatus = 'timeout';
  } else if (isAccountPlan) {
    if (!testsOk || !allSyntaxOk || !accountPlanChecks.allPlannedFilesOk) {
      verificationStatus = 'failed';
    } else if (!accountPlanChecks.checks.length || accountPlanChecks.hasUnsupportedChecks) {
      verificationStatus = 'missing_evidence';
    } else if (allSyntaxOk && accountPlanChecks.allPlannedFilesOk && accountPlanChecks.allSupportedChecksOk) {
      verificationStatus = 'passed';
    }
  } else if (
    !hasCalcLogic ||
    !staticUiChecks.hasIndexHtml ||
    (bridgeLogicTests.executed && bridgeLogicTests.contractExplicitMissing)
  ) {
    verificationStatus = 'contract_missing';
  } else if (allSyntaxOk && staticUiChecks.ok && bridgeLogicTests.ok && supplementalOk) {
    verificationStatus = 'passed';
  }

  const verificationOk = verificationStatus === 'passed';
  const uiRuntimeProof = {
    verifiedInLiveBrowser: false,
    status: 'NOT_PROVEN_LOGIC_AND_STATIC_ONLY',
    checksPerformed: [
      staticUiChecks.hasIndexHtml ? 'index_html_present' : 'index_html_missing',
      'local_asset_references_checked',
      'zero_external_network_references_checked',
    ],
    notProven:
      'Runner Node hanya memverifikasi logika (calc_logic.mjs), sintaks JS, dan aset statis HTML; interaksi klik UI dan tampilan visual di browser nyata belum diverifikasi oleh runner ini.',
  };

  return {
    runnerKind: 'bridge_node_verifier',
    verificationStatus,
    verificationOk,
    nodeExecutablePath: verifiedNode,
    projectDir: safeDir,
    shell: false,
    windowsHide: true,
    timeoutMs: Math.max(200, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
    maxOutputBytes: Math.max(256, Number(maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES),
    envCleaned: true,
    securityNote: RUNNER_SECURITY_NOTE,
    testedFilesSha256: manifest.files,
    syntaxChecks,
    staticUiChecks,
    bridgeLogicTests,
    executorSupplementalTests,
    accountPlanChecks,
    uiRuntimeProof,
  };
}
