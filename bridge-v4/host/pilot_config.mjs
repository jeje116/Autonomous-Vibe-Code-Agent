import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_V3_ROOM_IDS, parseChatGptRoomUrl } from '../extension/sw_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROTO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_PILOT_CONFIG_PATH = path.join(PROTO_ROOT, 'config', 'pilot_projects.json');

export const PRIMARY_V3_WORK_ROOT = fs.existsSync(path.join(PROTO_ROOT, '..', 'v3_worker.py')) ? path.dirname(PROTO_ROOT) : PROTO_ROOT;
export const PRIMARY_V3_CORE_DIR = PRIMARY_V3_WORK_ROOT;
// Note: sibling V4 CDP/Playwright experiment workspace (NOT primary V3, but still isolated from pilot output)
export const SIBLING_V4_EXPERIMENT_DIR = path.resolve(PROTO_ROOT, '..', 'bridge-v4-chatgpt-experiment');

export function normalizeFsPath(p) {
  return path.resolve(String(p || '').trim()).replace(/[\\/]+$/, '').toLowerCase();
}

export function isSubpathOrSame(candidatePath, basePath) {
  const cleanCandidate = path.resolve(String(candidatePath || ''));
  const cleanBase = path.resolve(String(basePath || ''));
  const rel = path.relative(cleanBase, cleanCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Single authoritative directory isolation guard reused by BOTH config loader and executor adapter.
 */
export function assertSafeProjectDirectory(
  projectDir,
  {
    protoRoot = PROTO_ROOT,
    primaryV3WorkRoot = PRIMARY_V3_WORK_ROOT,
    primaryV3CoreDir = PRIMARY_V3_CORE_DIR,
    siblingV4Dir = SIBLING_V4_EXPERIMENT_DIR,
  } = {}
) {
  const raw = String(projectDir || '').trim();
  if (!raw) {
    throw new Error('PILOT_PROJECT_DIR_REQUIRED');
  }
  if (!path.isAbsolute(raw)) {
    throw new Error(`PILOT_CONFIG_PROJECT_DIR_MUST_BE_ABSOLUTE: ${raw}`);
  }
  const resolved = path.resolve(raw);

  if (protoRoot && (isSubpathOrSame(resolved, protoRoot) || isSubpathOrSame(protoRoot, resolved))) {
    throw new Error(`PILOT_PROJECT_DIR_MUST_BE_SEPARATE_FROM_BRIDGE: ${resolved}`);
  }
  if (primaryV3CoreDir && (isSubpathOrSame(resolved, primaryV3CoreDir) || isSubpathOrSame(primaryV3CoreDir, resolved))) {
    throw new Error(`PILOT_PROJECT_DIR_CANNOT_OVERLAP_PRIMARY_V3_CORE: ${resolved}`);
  }
  if (primaryV3WorkRoot && (isSubpathOrSame(resolved, primaryV3WorkRoot) || isSubpathOrSame(primaryV3WorkRoot, resolved))) {
    throw new Error(`PILOT_PROJECT_DIR_CANNOT_OVERLAP_PRIMARY_V3: ${resolved}`);
  }
  if (siblingV4Dir && (isSubpathOrSame(resolved, siblingV4Dir) || isSubpathOrSame(siblingV4Dir, resolved))) {
    throw new Error(`PILOT_PROJECT_DIR_CANNOT_OVERLAP_SIBLING_V4_EXPERIMENT: ${resolved}`);
  }
  return resolved;
}

export function loadPilotProjectsConfig(
  pilotConfigPath = DEFAULT_PILOT_CONFIG_PATH,
  {
    allowedRoom = null,
    protoRoot = PROTO_ROOT,
    primaryV3WorkRoot = PRIMARY_V3_WORK_ROOT,
    primaryV3CoreDir = PRIMARY_V3_CORE_DIR,
    siblingV4Dir = SIBLING_V4_EXPERIMENT_DIR,
  } = {}
) {
  const raw = JSON.parse(fs.readFileSync(pilotConfigPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.projects) || raw.projects.length === 0) {
    throw new Error('PILOT_CONFIG_INVALID: projects array required');
  }

  const seenProjects = new Set();
  const seenRoomBindings = new Set();
  const normalizedProjects = [];

  for (const p of raw.projects) {
    const projectId = String(p?.projectId || '').trim();
    const chatgptProjectUrlId = String(p?.chatgptProjectUrlId || '').trim().toLowerCase();
    const chatgptRoomId = String(p?.chatgptRoomId || '').trim().toLowerCase();
    const expectedRoomTitle = String(p?.expectedRoomTitle || '').trim();

    if (!projectId || !/^[a-z0-9._-]+$/i.test(projectId)) {
      throw new Error(`PILOT_CONFIG_INVALID_PROJECT_ID: ${projectId}`);
    }
    const safeDir = assertSafeProjectDirectory(p?.projectDir, {
      protoRoot,
      primaryV3WorkRoot,
      primaryV3CoreDir,
      siblingV4Dir,
    });

    if (!/^g-p-[a-f0-9]{32}$/i.test(chatgptProjectUrlId)) {
      throw new Error(`PILOT_CONFIG_INVALID_CHATGPT_PROJECT_URL_ID: ${chatgptProjectUrlId}`);
    }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(chatgptRoomId)) {
      throw new Error(`PILOT_CONFIG_INVALID_CHATGPT_ROOM_ID: ${chatgptRoomId}`);
    }

    if (seenProjects.has(projectId.toLowerCase())) {
      throw new Error(`PILOT_CONFIG_DUPLICATE_PROJECT_ID: ${projectId}`);
    }
    seenProjects.add(projectId.toLowerCase());

    const roomKey = `${chatgptProjectUrlId}:${chatgptRoomId}`;
    if (seenRoomBindings.has(roomKey)) {
      throw new Error(`PILOT_CONFIG_DUPLICATE_ROOM_BINDING: ${roomKey}`);
    }
    seenRoomBindings.add(roomKey);

    if (allowedRoom) {
      const forbidden = new Set((allowedRoom.forbiddenRoomIds || []).map((x) => String(x).toLowerCase()));
      if (forbidden.has(chatgptRoomId) || FORBIDDEN_V3_ROOM_IDS.has(chatgptRoomId.slice(0, 13))) {
        throw new Error(`PILOT_ROOM_IS_FORBIDDEN_V3_ROOM: ${chatgptRoomId}`);
      }
      if (!allowedRoom.configured) {
        throw new Error('ALLOWED_ROOM_NOT_CONFIGURED');
      }
      if (
        chatgptProjectUrlId !== String(allowedRoom.projectUrlId || '').toLowerCase() ||
        chatgptRoomId !== String(allowedRoom.allowedRoomId || '').toLowerCase()
      ) {
        throw new Error(
          `PILOT_ROOM_MISMATCH_WITH_ALLOWED_ROOM: expected ${allowedRoom.projectUrlId}/${allowedRoom.allowedRoomId}, got ${chatgptProjectUrlId}/${chatgptRoomId}`
        );
      }
    }

    const rawExec = p.executor && typeof p.executor === 'object' ? { ...p.executor } : { kind: 'agy_cli_print' };
    const executor = {
      ...rawExec,
      executionMode: rawExec.executionMode || 'accept-edits',
      sandbox: rawExec.sandbox !== false,
      dangerouslySkipPermissions: rawExec.dangerouslySkipPermissions === true,
      disableSlashCommands: rawExec.disableSlashCommands !== false,
      printTimeoutSec: rawExec.printTimeoutSec ?? rawExec.timeoutSec ?? 180,
    };

    const rawVerifier = p.verifier && typeof p.verifier === 'object' ? { ...p.verifier } : {};
    const verifier = {
      kind: rawVerifier.kind || 'bridge_node_runner',
      nodeExecutablePath: rawVerifier.nodeExecutablePath || null,
      timeoutMs: Math.max(200, Number(rawVerifier.timeoutMs || 15000)),
      maxOutputBytes: Math.max(256, Number(rawVerifier.maxOutputBytes || 65536)),
    };

    normalizedProjects.push({
      projectId,
      description: String(p?.description || ''),
      projectDir: safeDir,
      chatgptProjectUrlId,
      chatgptRoomId,
      expectedRoomTitle,
      browserProfile: String(p?.browserProfile || ''),
      executor,
      verifier,
    });
  }

  return {
    schemaVersion: Number(raw.schemaVersion || 1),
    protectedPaths: {
      bridgeSource: protoRoot,
      primaryV3WorkRoot,
      primaryV3Core: primaryV3CoreDir,
      siblingV4Experiment: siblingV4Dir,
    },
    projects: normalizedProjects,
  };
}

/**
 * Resolve strictly by BOTH ChatGPT projectUrlId AND roomId.
 * Never resolves by roomTitle alone to avoid title collisions across rooms.
 */
export function resolvePilotProjectForRoom(pilotConfig, { projectUrlId, roomId, roomTitle = null } = {}) {
  if (!projectUrlId || !roomId) {
    return { ok: false, reason: 'MISSING_PROJECT_OR_ROOM_ID_TITLE_ONLY_FORBIDDEN' };
  }
  const cleanProj = String(projectUrlId).trim().toLowerCase();
  const cleanRoom = String(roomId).trim().toLowerCase();
  const matched = (pilotConfig?.projects || []).find(
    (p) => p.chatgptProjectUrlId === cleanProj && p.chatgptRoomId === cleanRoom
  );
  if (!matched) {
    return {
      ok: false,
      reason: 'ROOM_NOT_MAPPED_TO_PILOT_PROJECT',
      projectUrlId: cleanProj,
      roomId: cleanRoom,
    };
  }
  const titleMismatch = Boolean(
    roomTitle &&
    matched.expectedRoomTitle &&
    String(roomTitle).trim() !== matched.expectedRoomTitle
  );
  return {
    ok: true,
    project: matched,
    titleMismatchWarning: titleMismatch ? { expected: matched.expectedRoomTitle, actual: String(roomTitle).trim() } : null,
  };
}

export function inspectTargetProjectDirectory(projectDir) {
  const resolved = path.resolve(String(projectDir || ''));
  const exists = fs.existsSync(resolved);
  if (!exists) {
    return { projectDir: resolved, exists: false, isDirectory: false, fileCount: 0, files: [] };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    return { projectDir: resolved, exists: true, isDirectory: false, fileCount: 0, files: [] };
  }
  const files = [];
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(full);
      } else if (entry.isFile()) {
        files.push(path.relative(resolved, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(resolved);
  files.sort();
  return {
    projectDir: resolved,
    exists: true,
    isDirectory: true,
    fileCount: files.length,
    files,
  };
}

export function resolvePilotProjectMapping(
  {
    projectUrlId = null,
    roomId = null,
    roomUrl = null,
    roomTitle = null,
    expectedAllowedRoom = null,
  } = {},
  configPathOrObj = DEFAULT_PILOT_CONFIG_PATH
) {
  let effectiveProjId = String(projectUrlId || '').trim().toLowerCase();
  let effectiveRoomId = String(roomId || '').trim().toLowerCase();

  if (roomUrl) {
    const parsed = parseChatGptRoomUrl(roomUrl);
    if (!parsed.valid) {
      throw new Error(`INVALID_ROOM_URL_FOR_PROJECT_MAPPING: ${roomUrl}`);
    }
    if (effectiveProjId && effectiveProjId !== parsed.projectUrlId) {
      throw new Error('PROJECT_URL_ID_MISMATCH_WITH_URL');
    }
    if (effectiveRoomId && effectiveRoomId !== parsed.roomId) {
      throw new Error('ROOM_ID_MISMATCH_WITH_URL');
    }
    effectiveProjId = parsed.projectUrlId;
    effectiveRoomId = parsed.roomId;
  }

  if (!effectiveProjId || !effectiveRoomId) {
    throw new Error('ROOM_AND_PROJECT_URL_ID_REQUIRED_NEVER_TITLE_ONLY');
  }
  if (FORBIDDEN_V3_ROOM_IDS.has(effectiveRoomId.slice(0, 13))) {
    throw new Error(`FORBIDDEN_V3_ROOM_ID: ${effectiveRoomId}`);
  }

  const cfg = typeof configPathOrObj === 'string'
    ? loadPilotProjectsConfig(configPathOrObj, { allowedRoom: expectedAllowedRoom })
    : configPathOrObj;

  const resolved = resolvePilotProjectForRoom(cfg, {
    projectUrlId: effectiveProjId,
    roomId: effectiveRoomId,
    roomTitle,
  });
  if (!resolved.ok) {
    throw new Error(resolved.reason || 'ROOM_NOT_MAPPED_TO_PILOT_PROJECT');
  }

  const project = resolved.project;
  assertSafeProjectDirectory(project.projectDir);

  return {
    ...project,
    roomTitle: project.expectedRoomTitle || project.projectId,
    executor: {
      ...(project.executor || {}),
      executionMode: project.executor?.executionMode || 'accept-edits',
      sandbox: project.executor?.sandbox !== false,
      dangerouslySkipPermissions: project.executor?.dangerouslySkipPermissions === true,
      disableSlashCommands: project.executor?.disableSlashCommands !== false,
      printTimeoutSec: project.executor?.printTimeoutSec ?? project.executor?.timeoutSec ?? 180,
    },
    protectedPaths: cfg.protectedPaths || {
      bridgeSource: PROTO_ROOT,
      primaryV3WorkRoot: PRIMARY_V3_WORK_ROOT,
      primaryV3Core: PRIMARY_V3_CORE_DIR,
      siblingV4Experiment: SIBLING_V4_EXPERIMENT_DIR,
    },
    titleMismatchWarning: resolved.titleMismatchWarning,
  };
}
