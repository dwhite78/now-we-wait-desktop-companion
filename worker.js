importScripts('production.js', 'chat-archive.js');

const gameOrigin = 'https://now-we-wait.nl';
const gameMatch = gameOrigin + '/*';
const facilities = new Set(['refinery', 'foundry', 'workshop', 'fab']);
const alarmName = 'industry-readiness';
const intervalMs = 60_000;
const pendingReads = new Map();

function isGameUrl(url) {
  return typeof url === 'string' && url.startsWith(gameOrigin + '/');
}

async function gameTab(preferredId) {
  if (Number.isInteger(preferredId)) {
    const tab = await chrome.tabs.get(preferredId).catch(() => null);
    return isGameUrl(tab?.url) ? tab : null;
  }
  const tabs = await chrome.tabs.query({ url: gameMatch });
  return tabs.find(tab => tab.active && !tab.discarded) ?? tabs.find(tab => !tab.discarded);
}

async function readAndNotify(tab, storageKey, previous, includePlanner) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: readProduction,
    args: [includePlanner]
  });
  const snapshot = injection?.result;
  if (!snapshot) return null;
  await chrome.storage.session.set({ [storageKey]: snapshot });

  const previousKeys = new Set(previous?.buildings.map(building => building.key));
  const newlyReady = snapshot.buildings.filter(building => !previousKeys.has(building.key));
  const { alertsEnabled = true } = await chrome.storage.local.get('alertsEnabled');
  if (alertsEnabled && newlyReady.length) {
    const id = 'industry-batch:' + tab.id;
    await chrome.storage.session.set({ [id]: newlyReady[0] });
    try {
      await chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title: newlyReady.length === 1 ? newlyReady[0].name + ' batch ready' : newlyReady.length + ' Industry buildings ready',
        message: newlyReady.length === 1 ? 'You can press Start next batch now.' :
          newlyReady.map(building => building.name).join(', ')
      });
    } catch (error) {
      console.error(error);
    }
  }
  return snapshot;
}

async function snapshotFor(tab, requestPlanner = false) {
  if (!tab || tab.discarded) return null;
  const { productionPlannerEnabled = true } = await chrome.storage.local.get('productionPlannerEnabled');
  const includePlanner = requestPlanner && productionPlannerEnabled;
  const key = 'industry-status:' + tab.id;
  const { [key]: previous } = await chrome.storage.session.get(key);
  if (Array.isArray(previous?.factories) && (!includePlanner || previous.planner) && Date.now() - previous.checkedAt < intervalMs) return previous;
  if (!pendingReads.has(tab.id)) {
    const read = readAndNotify(tab, key, previous, includePlanner).catch(error => {
      console.error(error);
      return null;
    }).finally(() => pendingReads.delete(tab.id));
    pendingReads.set(tab.id, read);
  }
  return pendingReads.get(tab.id);
}

async function updateToolbar(snapshot) {
  const count = snapshot?.buildings.length ?? 0;
  const icon = count ? 'ready' : 'icon';
  const title = 'Now We Wait Desktop Companion';
  await Promise.all([
    chrome.action.setIcon({ path: { 16: 'icons/' + icon + '-16.png', 32: 'icons/' + icon + '-32.png' } }),
    chrome.action.setBadgeBackgroundColor({ color: '#55f4a7' }),
    chrome.action.setBadgeTextColor({ color: '#0a2419' }),
    chrome.action.setBadgeText({ text: count ? String(count) : '' }),
    chrome.action.setTitle({ title: count ? title + ' · ' + count + (count === 1 ? ' building ready' : ' buildings ready') : title })
  ]);
}

async function checkBackground() {
  await updateToolbar(await snapshotFor(await gameTab()));
}

async function ensureAlarm() {
  if (!await chrome.alarms.get(alarmName)) {
    await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
  void ensureAlarm().catch(console.error);
  void checkBackground().catch(console.error);
});
chrome.runtime.onStartup.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
  void ensureAlarm().catch(console.error);
  void checkBackground().catch(console.error);
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== alarmName) return;
  void checkBackground().catch(console.error);
  void refreshChatArchive().catch(() => {});

});

async function reveal(tabId, building) {
  const path = '/industry/factories/' + building.facility;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: revealFactory,
    args: [building.key, path]
  });
  return injection?.result === true;
}

async function openBuilding(tab, building) {
  if (!tab || !building || !facilities.has(building.facility)) return false;
  const url = gameOrigin + '/industry/factories/' + building.facility;
  if (tab.url === url) {
    if (!await reveal(tab.id, building)) return false;
    await chrome.tabs.update(tab.id, { active: true });
  } else {
    const key = 'industry-destination:' + tab.id;
    await chrome.storage.session.set({ [key]: building });
    try {
      await chrome.tabs.update(tab.id, { url, active: true });
    } catch (error) {
      await chrome.storage.session.remove(key);
      throw error;
    }
  }
  await chrome.windows.update(tab.windowId, { focused: true });
  return true;
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== 'complete' || !isGameUrl(tab.url)) return;
  void (async () => {
    const key = 'industry-destination:' + tabId;
    const { [key]: building } = await chrome.storage.session.get(key);
    if (!building || tab.url !== gameOrigin + '/industry/factories/' + building.facility) return;
    await chrome.storage.session.remove(key);
    await reveal(tabId, building);
  })().catch(console.error);
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('sidepanel.html')) return;
  if (message.type !== 'industry-status' && message.type !== 'open-industry-building') return;
  void (async () => {
    try {
      const tab = await gameTab(message.tabId);
      const snapshot = await snapshotFor(tab, message.type === 'industry-status' && message.includePlanner === true);
      if (message.type === 'industry-status') {
        void updateToolbar(snapshot).catch(console.error);
        const industry = snapshot && !message.includePlanner
          ? { checkedAt: snapshot.checkedAt, buildings: snapshot.buildings, factories: snapshot.factories }
          : snapshot;
        respond({ tabId: tab?.id, snapshot: industry, nextRefreshAt: snapshot ? snapshot.checkedAt + intervalMs : null });
        return;
      }
      const building = snapshot?.factories.find(entry => entry.key === message.key);
      respond({ opened: await openBuilding(tab, building) });
    } catch (error) {
      console.error(error);
      respond(null);
    }
  })();
  return true;
});

chrome.notifications.onClicked.addListener(id => {
  if (!id.startsWith('industry-batch:')) return;
  void (async () => {
    const tabId = Number(id.slice('industry-batch:'.length));
    if (!Number.isInteger(tabId)) return;
    const { [id]: building } = await chrome.storage.session.get(id);
    if (await openBuilding(await gameTab(tabId), building)) await chrome.notifications.clear(id);
  })().catch(console.error);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || changes.alertsEnabled?.newValue !== false) return;
  void (async () => {
    const alerts = await chrome.notifications.getAll();
    await Promise.all(Object.keys(alerts).filter(id => id.startsWith('industry-batch:'))
      .map(id => chrome.notifications.clear(id)));
  })().catch(console.error);
});

chrome.tabs.onRemoved.addListener(tabId => {
  const id = 'industry-batch:' + tabId;
  void chrome.storage.session.remove([id, 'industry-destination:' + tabId, 'industry-status:' + tabId])
    .catch(console.error);
  void chrome.notifications.clear(id).catch(console.error);
  void checkBackground().catch(console.error);
});
