import fs from 'node:fs';
import path from 'node:path';
import { assertSafeProjectDirectory } from './pilot_config.mjs';
import { isValidUuid } from '../extension/sw_core.mjs';
import { PilotOrchestrator } from './pilot_orchestrator.mjs';
import { DEFAULT_ACCOUNT_EFFORT, DEFAULT_ACCOUNT_MODEL } from './account_session.mjs';
export function resolveAccountRoomProjectConfig({ room, allowedRoom, projectConfigResolver = null } = {}) {
  if (typeof projectConfigResolver === 'function') {
    return projectConfigResolver({ room, allowedRoom }) || null;
  }
  const root = allowedRoom?.projectsRoot;
  const userId = String(allowedRoom?.userId || '').trim();
  const projectId = String(room?.extracted_project_id || '').trim();
  const roomId = String(room?.room_id || '').toLowerCase();
  const safeSegment = value => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value);
  if (!root || !path.isAbsolute(root) || !safeSegment(userId) || !safeSegment(projectId) ||
      !isValidUuid(roomId) || allowedRoom.projectUrlId !== 'account:' + userId.toLowerCase() ||
      room.title.toLowerCase() !== (userId + ' - ' + projectId).toLowerCase()) return null;
  const projectDir = assertSafeProjectDirectory(path.join(root, userId, projectId));
  for (let dir = projectDir; ; dir = path.dirname(dir)) {
    if (fs.existsSync(dir) && fs.realpathSync.native(dir).toLowerCase() !== path.resolve(dir).toLowerCase()) return null;
    if (dir === path.dirname(dir)) break;
  }
  return { bridgeMode: 'account_rooms', projectId, projectDir, userId,
    chatgptRoomId: roomId, chatgptProjectUrlId: allowedRoom.projectUrlId, expectedRoomTitle: room.title,
    baseAgentsDir: allowedRoom?.baseAgentsDir || null,
    accountSessionFilePath: allowedRoom?.accountSessionFilePath || null,
    executor: {
      model: DEFAULT_ACCOUNT_MODEL,
      effort: DEFAULT_ACCOUNT_EFFORT,
      ...(allowedRoom?.executor || {}),
      ...(allowedRoom?.autoApproveToolsFor?.userId === userId &&
          allowedRoom.autoApproveToolsFor.projectId === projectId &&
          allowedRoom.autoApproveToolsFor.roomId === roomId
        ? {sandbox:true,allowDangerousBypass:true,dangerouslySkipPermissions:true} : {}),
    } };
}


export const createRoomOrchestrator = options => new PilotOrchestrator(options);
