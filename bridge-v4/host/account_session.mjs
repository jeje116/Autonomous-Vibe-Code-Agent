import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeProjectDirectory } from './pilot_config.mjs';
import { isValidUuid } from '../extension/sw_core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_ACCOUNT_MODEL = 'gemini-4-hydrogen-low';
export const DEFAULT_ACCOUNT_EFFORT = 'low';
export const DEFAULT_SESSION_REL_PATH = path.join('.bridge-v4', 'account_session.json');

export function getAccountSessionFilePath(projectDir, sessionFilePath = null) {
  const safeDir = assertSafeProjectDirectory(projectDir);
  if (sessionFilePath) {
    return path.resolve(sessionFilePath);
  }
  return path.join(safeDir, DEFAULT_SESSION_REL_PATH);
}

export function buildAccountSessionKey({ userId, projectId, roomId }) {
  const cleanUser = String(userId || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRoom = String(roomId || '').trim().toLowerCase();
  if (!cleanUser) throw new Error('ACCOUNT_SESSION_USER_ID_REQUIRED');
  if (!cleanProject) throw new Error('ACCOUNT_SESSION_PROJECT_ID_REQUIRED');
  if (!isValidUuid(cleanRoom)) throw new Error(`ACCOUNT_SESSION_INVALID_ROOM_UUID: ${roomId}`);
  return `${cleanUser}::${cleanProject}::${cleanRoom}`;
}

export function loadAccountSession({ projectDir, userId, projectId, roomId, sessionFilePath = null }) {
  const filePath = getAccountSessionFilePath(projectDir, sessionFilePath);
  const key = buildAccountSessionKey({ userId, projectId, roomId });
  if (!fs.existsSync(filePath)) {
    return { exists: false, filePath, key, conversationId: null, record: null };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  const sessions = data?.sessions && typeof data.sessions === 'object' ? data.sessions : {};
  const record = sessions[key] || null;
  const conversationId = record?.conversationId ? String(record.conversationId).trim() : null;
  return {
    exists: Boolean(record),
    filePath,
    key,
    conversationId: conversationId || null,
    record,
  };
}

export function saveAccountSession({
  projectDir,
  userId,
  projectId,
  roomId,
  conversationId,
  sessionFilePath = null,
}) {
  const cleanConvId = String(conversationId || '').trim();
  if (!cleanConvId) {
    throw new Error('ACCOUNT_SESSION_CONVERSATION_ID_REQUIRED');
  }
  const filePath = getAccountSessionFilePath(projectDir, sessionFilePath);
  const key = buildAccountSessionKey({ userId, projectId, roomId });

  let data = { version: 1, sessions: {} };
  if (fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      data = {
        version: parsed.version || 1,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? { ...parsed.sessions } : {},
      };
    }
  }

  const existing = data.sessions[key];
  if (existing?.conversationId && String(existing.conversationId).trim() !== cleanConvId) {
    throw new Error(
      `CONVERSATION_REPLACEMENT_REFUSED: existing=${existing.conversationId} attempted=${cleanConvId} key=${key}`
    );
  }

  const now = new Date().toISOString();
  const nextRecord = {
    userId: String(userId).trim(),
    projectId: String(projectId).trim(),
    roomId: String(roomId).trim().toLowerCase(),
    conversationId: cleanConvId,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  data.sessions[key] = nextRecord;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

  return {
    filePath,
    key,
    conversationId: cleanConvId,
    record: nextRecord,
  };
}

export function verifyOrPersistConversationId({
  projectDir,
  userId,
  projectId,
  roomId,
  expectedConversationId = null,
  returnedConversationId = null,
  sessionFilePath = null,
}) {
  const cleanExpected = expectedConversationId ? String(expectedConversationId).trim() : null;
  const cleanReturned = returnedConversationId ? String(returnedConversationId).trim() : null;

  if (cleanExpected && cleanReturned && cleanExpected !== cleanReturned) {
    return {
      ok: false,
      status: 'CONVERSATION_REPLACEMENT_REFUSED',
      conversationId: cleanExpected,
      error: `CONVERSATION_REPLACEMENT_REFUSED: expected=${cleanExpected} returned=${cleanReturned}`,
    };
  }

  const effectiveId = cleanExpected || cleanReturned;
  if (!effectiveId) {
    return {
      ok: true,
      status: 'NO_CONVERSATION_ID',
      conversationId: null,
      error: null,
    };
  }

  const saved = saveAccountSession({
    projectDir,
    userId,
    projectId,
    roomId,
    conversationId: effectiveId,
    sessionFilePath,
  });

  return {
    ok: true,
    status: cleanExpected ? 'CONVERSATION_REUSED' : 'CONVERSATION_PERSISTED',
    conversationId: saved.conversationId,
    record: saved.record,
    error: null,
  };
}

export function resolveDefaultBaseAgentsDir(projectDir = null) {
  const adjacentToRepo = path.resolve(__dirname, '..', '..', 'base_agents');
  if (fs.existsSync(adjacentToRepo) && fs.statSync(adjacentToRepo).isDirectory()) {
    return adjacentToRepo;
  }
  const packagedBaseAgents = path.resolve(__dirname, '..', 'base_agents');
  if (fs.existsSync(packagedBaseAgents) && fs.statSync(packagedBaseAgents).isDirectory()) {
    return packagedBaseAgents;
  }
  if (projectDir) {
    const adjacentToProject = path.resolve(projectDir, '..', 'base_agents');
    if (fs.existsSync(adjacentToProject) && fs.statSync(adjacentToProject).isDirectory()) {
      return adjacentToProject;
    }
  }
  return adjacentToRepo;
}

export function bootstrapAgentsFromBase({ projectDir, baseAgentsDir = null } = {}) {
  const safeProjectDir = assertSafeProjectDirectory(projectDir);
  const sourceDir = baseAgentsDir ? path.resolve(baseAgentsDir) : resolveDefaultBaseAgentsDir(safeProjectDir);
  const targetDir = path.join(safeProjectDir, '.agents');

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return {
      bootstrapped: false,
      reason: 'BASE_AGENTS_NOT_FOUND',
      sourceDir,
      targetDir,
      copied: [],
      preserved: [],
    };
  }

  const copied = [];
  const preserved = [];

  function walkAndCopy(curSrcDir) {
    const entries = fs.readdirSync(curSrcDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      if (ent.isSymbolicLink()) continue;

      const srcPath = path.join(curSrcDir, ent.name);
      const rel = path.relative(sourceDir, srcPath);
      const destPath = path.resolve(targetDir, rel);
      const relCheck = path.relative(targetDir, destPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`UNSAFE_AGENTS_BOOTSTRAP_PATH: ${destPath}`);
      }

      if (ent.isDirectory()) {
        walkAndCopy(srcPath);
      } else if (ent.isFile()) {
        if (fs.existsSync(destPath)) {
          preserved.push(rel.split(path.sep).join('/'));
          continue;
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, fs.readFileSync(srcPath), { flag: 'wx' });
        copied.push(rel.split(path.sep).join('/'));
      }
    }
  }

  walkAndCopy(sourceDir);

  return {
    bootstrapped: true,
    reason: null,
    sourceDir,
    targetDir,
    copied,
    preserved,
  };
}
