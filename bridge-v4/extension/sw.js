import { ALLOWED_WEB_ORIGIN, ExtensionController } from './sw_core.mjs';

const SW_ENTRYPOINT_BUILD_ID = 'v4ext-sw-entry-20261207-r15';
const MANIFEST_VERSION = typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest()?.version || null : null;
const NATIVE_HOST_NAME = 'com.jma.bridge_v4_ext_exp';
const RECONNECT_ALARM = 'bridge_v4_reconnect_native';

// Non-authoritative port handle only; SQLite via Native Messaging Host is the single source of truth.
let nativePort = null;
const pendingHostRequests = new Map();
let reqSeq = 0;

function ensureNativeConnected(onHostCmd) {
  if (nativePort) return nativePort;
  nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);

  nativePort.onMessage.addListener((msg) => {
    if (msg && typeof msg.reqId === 'string' && pendingHostRequests.has(msg.reqId)) {
      const pending = pendingHostRequests.get(msg.reqId);
      pendingHostRequests.delete(msg.reqId);
      pending.resolve(msg);
      return;
    }
    if (msg && msg.type === 'HOST_CMD') {
      onHostCmd(msg).catch((err) => {
        console.error('[sw] host command error:', err);
      });
    }
  });

  nativePort.onDisconnect.addListener(() => {
    const errText = chrome.runtime.lastError?.message || 'disconnected';
    nativePort = null;
    for (const [, p] of pendingHostRequests) {
      p.reject(new Error(`NATIVE_HOST_DISCONNECTED: ${errText}`));
    }
    pendingHostRequests.clear();
  });

  return nativePort;
}

function callNativeHost(cmd, payload = {}, senderMeta = null) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensureNativeConnected((msg) => controller.handleHostCommand(msg));
    } catch (err) {
      reject(err);
      return;
    }
    const reqId = `sw_${Date.now()}_${++reqSeq}`;
    const timer = setTimeout(() => {
      if (pendingHostRequests.has(reqId)) {
        pendingHostRequests.delete(reqId);
        reject(new Error(`NATIVE_HOST_TIMEOUT cmd=${cmd}`));
      }
    }, 15000);

    pendingHostRequests.set(reqId, {
      resolve: (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    const runtimeIdentity =
      typeof controller !== 'undefined' && controller
        ? controller.getRuntimeIdentity()
        : {
            swEntryBuildId: SW_ENTRYPOINT_BUILD_ID,
            manifestVersion: MANIFEST_VERSION,
          };

    port.postMessage({
      reqId,
      cmd,
      payload,
      senderMeta,
      runtimeIdentity,
    });
  });
}

const controller = new ExtensionController({
  expectedExtensionId: chrome.runtime.id,
  allowedOrigin: ALLOWED_WEB_ORIGIN,
  callNativeHost,
  tabsApi: chrome.tabs,
  windowsApi: chrome.windows || null,
  storageApi: chrome.storage?.local || null,
  swEntryBuildId: SW_ENTRYPOINT_BUILD_ID,
  manifestVersion: MANIFEST_VERSION,
});

// Synchronous top-level MV3 listener registrations
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  controller.getAuthoritativeHostState().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  controller.getAuthoritativeHostState().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    controller.getAuthoritativeHostState().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  controller
    .handleContentMessage(msg, sender)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err.message }));
  return true;
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  controller.handleTabActivated(activeInfo).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  controller.handleTabUpdated(tabId, changeInfo, tab).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  controller.handleTabRemoved(tabId).catch(() => {});
});
