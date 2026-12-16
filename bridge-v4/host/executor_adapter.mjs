import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './ledger.mjs';
import { assertSafeProjectDirectory } from './pilot_config.mjs';

export const DEFAULT_AGY_BINARY = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
const SUPPORTED_MODES = new Set(['accept-edits', 'plan']);

export function captureDirectoryManifest(rootDir) {
  const resolved = path.resolve(rootDir);
  if (!fs.existsSync(resolved)) {
    return { exists: false, rootDir: resolved, fileCount: 0, files: {} };
  }
  const files = {};
  function walk(curDir) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(resolved, full).split(path.sep).join('/');
        const buf = fs.readFileSync(full);
        files[rel] = {
          bytes: buf.length,
          sha256: sha256(buf),
        };
      }
    }
  }
  walk(resolved);
  return {
    exists: true,
    rootDir: resolved,
    fileCount: Object.keys(files).length,
    files,
  };
}

export function diffDirectoryManifests(before, after) {
  const bFiles = before?.files || {};
  const aFiles = after?.files || {};
  const created = [];
  const modified = [];
  const unchanged = [];
  const deleted = [];

  for (const rel of Object.keys(aFiles).sort()) {
    if (!Object.prototype.hasOwnProperty.call(bFiles, rel)) {
      created.push(rel);
    } else if (bFiles[rel].sha256 !== aFiles[rel].sha256 || bFiles[rel].bytes !== aFiles[rel].bytes) {
      modified.push(rel);
    } else {
      unchanged.push(rel);
    }
  }
  for (const rel of Object.keys(bFiles).sort()) {
    if (!Object.prototype.hasOwnProperty.call(aFiles, rel)) {
      deleted.push(rel);
    }
  }

  return {
    created,
    modified,
    deleted,
    unchanged,
    totalFilesAfter: Object.keys(aFiles).length,
  };
}

export function buildStrippedAgyEnv(baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (!k.toUpperCase().startsWith('ANTIGRAVITY')) {
      env[k] = v;
    }
  }
  return env;
}

export function inspectAgyPermissionMechanisms({ binaryPath = DEFAULT_AGY_BINARY, homeDir = os.homedir() } = {}) {
  const exePath = String(binaryPath || DEFAULT_AGY_BINARY);
  const exists = fs.existsSync(exePath);
  const cliSettingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  const cliSettingsExists = fs.existsSync(cliSettingsPath);
  return {
    kind: 'agy_cli_print',
    binaryPath: exePath,
    binaryExists: exists,
    ready: exists,
    reason: exists ? null : `EXECUTOR_BINARY_NOT_FOUND: ${exePath}`,
    defaultPolicy: {
      dangerouslySkipPermissions: false,
      sandbox: true,
      executionMode: 'accept-edits',
      cliSettingsPath,
      cliSettingsExists,
      documentedSettingsSupport: 'agy --settings <json-or-path>, --sandbox, --mode accept-edits, /permissions allow|ask|deny',
      knownLimitation:
        'cwd dan manifest filesystem bukan sandbox OS. Mode --mode auto tidak tersedia pada akun ini. Menurut dokumentasi resmi Antigravity, --sandbox di Windows memakai AppContainer (syarat Win11 24H2+ / update Agustus 2026+) dan hanya membatasi subproses shell; tanpa settings/allow-rule (toolPermission/permissions.allow) di mode headless (-p), agy mengizinkan edit file (--mode accept-edits) tetapi menolak eksekusi perintah shell dengan denied_actions.',
    },
  };
}

export function verifyExecutorCapability({ binaryPath = DEFAULT_AGY_BINARY } = {}) {
  return inspectAgyPermissionMechanisms({ binaryPath });
}

export function assertSafeExecutorProjectDir(projectDir, opts = {}) {
  return assertSafeProjectDirectory(projectDir, opts);
}

/**
 * Construct agy CLI arguments with safe defaults (NO permission bypass by default).
 */
export function buildAgyExecutionArgs({
  promptText,
  executionMode = 'accept-edits',
  sandbox = true,
  printTimeoutSec = 180,
  dangerouslySkipPermissions = false,
  allowDangerousBypass = false,
  disableSlashCommands = true,
  conversationId = null,
  model = 'gemini-4-hydrogen-low',
  effort = 'low',
} = {}) {
  if (dangerouslySkipPermissions === true) {
    if (allowDangerousBypass !== true) {
      throw new Error('EXECUTOR_PERMISSION_BYPASS_REFUSED: dangerouslySkipPermissions is disabled by default and requires explicit opt-in');
    }
  }

  const args = ['-p', String(promptText ?? ''), '--output-format', 'json'];

  if (executionMode) {
    const cleanMode = String(executionMode).trim();
    if (!SUPPORTED_MODES.has(cleanMode)) {
      throw new Error(`UNSUPPORTED_AGY_EXECUTION_MODE: ${cleanMode} (allowed: accept-edits, plan; note --mode auto unavailable on this account)`);
    }
    args.push('--mode', cleanMode);
  }
  if (sandbox !== false) {
    args.push('--sandbox');
  }
  if (dangerouslySkipPermissions === true && allowDangerousBypass === true) {
    args.push('--dangerously-skip-permissions');
  }
  if (disableSlashCommands !== false) {
    args.push('--disable-slash-commands');
  }
  if (Number(printTimeoutSec) > 0) {
    args.push('--print-timeout', `${Number(printTimeoutSec)}s`);
  }
  if (conversationId && String(conversationId).trim()) {
    args.push('--conversation', String(conversationId).trim());
  }
  if (model && String(model).trim()) {
    args.push('--model', String(model).trim());
  }
  if (effort && String(effort).trim()) {
    args.push('--effort', String(effort).trim());
  }

  return {
    args,
    effectivePolicy: {
      executionMode: executionMode || 'default',
      sandbox: sandbox !== false,
      dangerouslySkipPermissions: Boolean(dangerouslySkipPermissions === true && allowDangerousBypass === true),
      disableSlashCommands: disableSlashCommands !== false,
      conversationId: conversationId && String(conversationId).trim() ? String(conversationId).trim() : null,
      model: model && String(model).trim() ? String(model).trim() : null,
      effort: effort && String(effort).trim() ? String(effort).trim() : null,
    },
  };
}

function parseAgyJsonStdout(stdout) {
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

export async function runAgyPrintExecutor({
  binaryPath = DEFAULT_AGY_BINARY,
  projectDir,
  promptText,
  executionMode = 'accept-edits',
  sandbox = true,
  printTimeoutSec = 180,
  dangerouslySkipPermissions = false,
  allowDangerousBypass = false,
  disableSlashCommands = true,
  conversationId = null,
  model = 'gemini-4-hydrogen-low',
  effort = 'low',
  spawnFn = spawn,
}) {
  const safeDir = assertSafeExecutorProjectDir(projectDir);
  if (!fs.existsSync(safeDir)) {
    fs.mkdirSync(safeDir, { recursive: true });
  }
  const cap = verifyExecutorCapability({ binaryPath });
  if (!cap.ready) {
    return {
      ok: false,
      exitCode: null,
      status: 'BINARY_MISSING',
      conversationId: null,
      response: null,
      durationSeconds: null,
      numTurns: null,
      error: cap.reason,
    };
  }

  let builtArgs;
  try {
    builtArgs = buildAgyExecutionArgs({
      promptText,
      executionMode,
      sandbox,
      printTimeoutSec,
      dangerouslySkipPermissions,
      allowDangerousBypass,
      disableSlashCommands,
      conversationId,
      model,
      effort,
    });
  } catch (policyErr) {
    return {
      ok: false,
      exitCode: null,
      status: 'PERMISSION_POLICY_REFUSED',
      conversationId: null,
      response: null,
      durationSeconds: null,
      numTurns: null,
      error: policyErr.message,
    };
  }

  const { args, effectivePolicy } = builtArgs;
  const timeoutMs = (Number(printTimeoutSec) > 0 ? Number(printTimeoutSec) + 30 : 300) * 1000;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawnFn(cap.binaryPath, args, {
      cwd: safeDir,
      env: buildStrippedAgyEnv(process.env),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: null,
        timedOut,
        status: 'SPAWN_ERROR',
        effectivePolicy,
        conversationId: null,
        response: null,
        durationSeconds: null,
        numTurns: null,
        stdout,
        stderr,
        error: String(err?.message || err),
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const parsed = parseAgyJsonStdout(stdout);
      const deniedActions = Array.isArray(parsed?.denied_actions) ? parsed.denied_actions : [];
      const hasDeniedActions = deniedActions.length > 0;
      const rawStatus = parsed?.status || (timedOut ? 'TIMEOUT' : code === 0 ? 'UNKNOWN_JSON' : 'FAILED');
      const status = hasDeniedActions && rawStatus === 'SUCCESS' ? 'PERMISSION_DENIED_HEADLESS' : rawStatus;
      // The CLI can expire its own timer before the parent watchdog fires.
      if (code === 3 && /print timeout after/i.test(String(parsed?.error || '') + stderr)) timedOut = true;
      const ok = Boolean(!timedOut && code === 0 && parsed && parsed.status === 'SUCCESS' && !hasDeniedActions);
      const deniedNames = deniedActions.map((d) => `${d?.action || 'unknown'}:${d?.display_name || ''}`).join(', ');
      const stderrText = stderr.trim() || null;
      const permissionDeniedHit =
        hasDeniedActions ||
        (!ok && /permission|prompt|stdin|confirm|sandbox|denied/i.test(`${stderrText || ''}\n${parsed?.error || ''}`));
      resolve({
        ok,
        exitCode: code,
        timedOut,
        status,
        effectivePolicy,
        deniedActions,
        permissionNote: hasDeniedActions
          ? `HEADLESS_TOOL_PERMISSION_DENIED: ${deniedNames}`
          : permissionDeniedHit
            ? 'NON_INTERACTIVE_PERMISSION_OR_SANDBOX_LIMIT_HIT'
            : null,
        conversationId: parsed?.conversation_id || null,
        response: typeof parsed?.response === 'string' ? parsed.response : null,
        durationSeconds: typeof parsed?.duration_seconds === 'number' ? parsed.duration_seconds : null,
        numTurns: typeof parsed?.num_turns === 'number' ? parsed.num_turns : null,
        usage: parsed?.usage || null,
        stdout,
        stderr: stderrText,
        error: ok
          ? null
          : timedOut
            ? (parsed?.error || 'AGY_EXECUTOR_TIMEOUT')
            : hasDeniedActions
              ? `AGY_DENIED_ACTIONS: ${deniedNames}${stderrText ? ` | ${stderrText}` : ''}`
              : parsed?.error || (!parsed ? 'INVALID_AGY_JSON_OUTPUT' : `AGY_STATUS_${status}_EXIT_${code}`),
      });
    });
  });
}
