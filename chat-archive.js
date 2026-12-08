const archiveKey = 'chatArchiveV1';
const archiveChannels = ['general', 'alliance', 'crosstrade'];
const archiveAgeMs = 30 * 24 * 60 * 60_000;
const archiveLimit = 3000;
const archiveByteLimit = 2_500_000;
let archiveQueue = Promise.resolve();

// Serialized into the game tab. Read the existing stores without invoking a game service.
function readChatBuffers(consent) {
  if (location.origin !== 'https://now-we-wait.nl') return null;
  const app = document.querySelector('#app')?.__vue_app__;
  const stores = app?.config?.globalProperties?.$pinia?.state?.value;
  const player = stores?.game?.player;
  const chat = stores?.chat;
  if (!Number.isSafeInteger(player?.ID) || !chat?.channelsKnown) return null;

  const providers = app._context?.provides ?? {};
  const client = Reflect.ownKeys(providers).map(key => providers[key])
    .find(value => typeof value?.getQueryData === 'function');
  const member = client?.getQueryData(['alliances', 'mine'])?.Alliance;
  const account = String(player.ID);
  const created = Date.parse(member?.CreatedAt);
  const alliance = typeof member?.Tag === 'string' && member.Tag.trim() && Number.isFinite(created)
    ? encodeURIComponent(member.Tag.trim().toLowerCase()) + '@' + created : null;
  const allianceScope = alliance ? account + ':' + alliance : null;
  const allianceSince = allianceScope ? consent[allianceScope] : undefined;
  const rows = [];
  for (const channel of ['general', 'alliance', 'crosstrade']) {
    if (chat.left?.includes(channel) || (channel === 'alliance' && !Number.isFinite(allianceSince))) continue;
    for (const message of chat[channel]?.messages ?? []) {
      const timestamp = Date.parse(message.Timestamp);
      if (message.Channel !== channel || !Number.isSafeInteger(message.ID) || !Number.isFinite(timestamp) ||
          typeof message.FromUsername !== 'string' || typeof message.Content !== 'string' ||
          (channel === 'alliance' && timestamp < allianceSince)) continue;
      rows.push({ id: message.ID, channel, timestamp, author: message.FromUsername, text: message.Content });
    }
  }
  return { account, alliance, rows };
}

function enqueueArchive(task) {
  const run = archiveQueue.then(task);
  archiveQueue = run.catch(() => {});
  return run;
}

function emptyArchive() {
  return { current: null, rows: [], consent: {}, cleared: {} };
}

function archiveScope(account, alliance, channel) {
  return channel === 'alliance' ? (alliance ? account + ':alliance:' + alliance : null) : account + ':' + channel;
}

function pruneArchive(archive, now) {
  const newest = [];
  let bytes = 0;
  for (const row of archive.rows) {
    if (row.timestamp < now - archiveAgeMs) continue;
    bytes += JSON.stringify(row).length * 3;
    if (bytes > archiveByteLimit || newest.length >= archiveLimit) break;
    newest.push(row);
  }
  let changed = archive.rows.length !== newest.length;
  archive.rows = newest;
  for (const [scope, time] of Object.entries(archive.cleared)) {
    if (time < now - archiveAgeMs) {
      delete archive.cleared[scope];
      changed = true;
    }
  }
  return changed;
}

function mergeChatSnapshot(archive, snapshot, now) {
  const latest = new Map(archive.rows.map(row => [row.scope + ':' + row.id, row]));
  for (const row of snapshot.rows) {
    if (!archiveChannels.includes(row.channel) || !Number.isSafeInteger(row.id) ||
        !Number.isFinite(row.timestamp) || row.timestamp > now + 60_000 ||
        typeof row.author !== 'string' || typeof row.text !== 'string') continue;
    const scope = archiveScope(snapshot.account, snapshot.alliance, row.channel);
    if (!scope || row.timestamp < (archive.cleared[scope] ?? 0)) continue;
    if (row.channel === 'alliance') {
      const since = archive.consent[snapshot.account + ':' + snapshot.alliance];
      if (!Number.isFinite(since) || row.timestamp < since) continue;
    }
    latest.set(scope + ':' + row.id, {
      ...row, scope, author: row.author.slice(0, 120), text: row.text.slice(0, 3000)
    });
  }
  archive.current = { account: snapshot.account, alliance: snapshot.alliance, checkedAt: now };
  archive.rows = [...latest.values()].sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);
  pruneArchive(archive, now);
}

async function captureChatInto(archive) {
  const tab = await gameTab();
  if (!tab || tab.discarded) return false;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: 'MAIN', func: readChatBuffers, args: [archive.consent]
  });
  const snapshot = injection?.result;
  if (!snapshot) return false;
  mergeChatSnapshot(archive, snapshot, Date.now());
  return true;
}

async function loadChatArchive() {
  const { [archiveKey]: archive = emptyArchive() } = await chrome.storage.local.get(archiveKey);
  return archive;
}

function currentChatView(archive, connected) {
  const current = archive.current;
  const scopes = new Set(current ? archiveChannels.map(channel =>
    archiveScope(current.account, current.alliance, channel)) : []);
  return {
    connected,
    identity: current ? current.account + ':' + (current.alliance ?? '') : null,
    available: Boolean(current),
    allianceAvailable: Boolean(current?.alliance),
    allianceEnabled: Boolean(current?.alliance && archive.consent[current.account + ':' + current.alliance]),
    checkedAt: current?.checkedAt ?? null,
    rows: archive.rows.filter(row => scopes.has(row.scope)).map(({scope, ...row}) => row)
  };
}

function refreshChatArchive() {
  return enqueueArchive(async () => {
    const archive = await loadChatArchive();
    const captured = await captureChatInto(archive).catch(() => false);
    if (captured || pruneArchive(archive, Date.now())) await chrome.storage.local.set({ [archiveKey]: archive });
  });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('chat-history.html') ||
      !['chat-history-read', 'chat-history-consent', 'chat-history-clear'].includes(message?.type)) return;
  void enqueueArchive(async () => {
    const archive = await loadChatArchive();
    const now = Date.now();
    let connected = null;
    if (message.type === 'chat-history-read' && message.capture === true) {
      connected = await captureChatInto(archive).catch(() => false);
    }
    const current = archive.current;
    if (message.type !== 'chat-history-read' &&
        (!current || message.identity !== current.account + ':' + (current.alliance ?? ''))) {
      return { error: 'The signed-in account changed. Reopen Chat History to check the current account.' };
    }
    if (message.type === 'chat-history-consent') {
      if (!current?.alliance || typeof message.enabled !== 'boolean') return { error: 'Open a signed-in Alliance game tab first.' };
      const key = current.account + ':' + current.alliance;
      if (message.enabled) {
        connected = await captureChatInto(archive).catch(() => false);
        if (!connected || archive.current?.account !== current.account || archive.current?.alliance !== current.alliance) {
          return { error: 'Alliance membership changed or could not be verified. Refresh the history and try again.' };
        }
        archive.consent[key] ??= Date.now();
      } else {
        delete archive.consent[key];
      }
    }
    if (message.type === 'chat-history-clear') {
      const scope = current && archiveChannels.includes(message.channel) &&
        archiveScope(current.account, current.alliance, message.channel);
      if (!scope) return { error: 'Choose a saved channel first.' };
      archive.rows = archive.rows.filter(row => row.scope !== scope);
      archive.cleared[scope] = now;
    }
    const pruned = pruneArchive(archive, now);
    if (connected || pruned || message.type !== 'chat-history-read') {
      await chrome.storage.local.set({ [archiveKey]: archive });
    }
    return currentChatView(archive, connected);
  }).then(respond, () => respond({ error: 'Unable to read local chat history.' }));
  return true;
});
