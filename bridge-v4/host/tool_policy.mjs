export function autoTools(config, projectId, roomId) {
  if (config?.bridgeMode !== 'account_rooms' || !config.userId || !projectId || !roomId ||
      config.projectUrlId !== 'account:' + config.userId.toLowerCase()) return false;
  const one = config.autoApproveToolsFor;
  return config.autoApproveToolsUserId === config.userId ||
    (one?.userId === config.userId && one.projectId === projectId && one.roomId === roomId);
}
