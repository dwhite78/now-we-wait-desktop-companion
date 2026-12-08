const devUsername = 'elnaeth';
const channels = { general: 'General', alliance: 'Alliance', crosstrade: 'Crosstrade' };
const search = document.querySelector('#search');
const dateRange = document.querySelector('#date-range');
const consent = document.querySelector('#alliance-enabled');
const consentNote = document.querySelector('#alliance-note');
const status = document.querySelector('#capture-status');
const empty = document.querySelector('#empty');
const table = document.querySelector('#history');
const messages = document.querySelector('#messages');
const clear = document.querySelector('#clear-channel');
const more = document.querySelector('#more');
const filters = [...document.querySelectorAll('[data-channel]')];
const timeFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
let channel = 'all';
let limit = 100;
let view;
let busy = false;
let refreshPending = false;

function render() {
  const term = search.value.trim().toLocaleLowerCase();
  const earliest = Date.now() - Number(dateRange.value) * 86_400_000;
  const rows = (view?.rows ?? []).filter(row =>
    (channel === 'dev' ? row.author.trim().toLowerCase() === devUsername :
      channel === 'all' || row.channel === channel) && row.timestamp >= earliest &&
    (!term || row.author.toLocaleLowerCase().includes(term) || row.text.toLocaleLowerCase().includes(term)));
  const fragment = document.createDocumentFragment();
  for (const row of rows.slice(0, limit)) {
    const tr = document.createElement('tr');
    tr.insertCell().textContent = timeFormat.format(row.timestamp);
    const label = tr.insertCell();
    label.className = 'channel-label';
    label.textContent = channels[row.channel];
    tr.insertCell().textContent = row.author;
    tr.insertCell().textContent = row.text;
    fragment.append(tr);
  }
  messages.replaceChildren(fragment);
  empty.hidden = rows.length > 0;
  empty.textContent = channel === 'alliance' && !view?.allianceEnabled && !term
    ? 'Alliance logging is off. Enable it to save new messages.'
    : channel === 'dev' ? 'No saved messages from Elnaeth match these filters.'
      : 'No saved messages match these filters.';
  table.hidden = rows.length === 0;
  more.hidden = rows.length <= limit;
  consent.checked = Boolean(view?.allianceEnabled);
  consent.disabled = busy || !view?.allianceAvailable;
  consentNote.textContent = view?.allianceAvailable
    ? 'Enable to save new Alliance messages on this device.'
    : 'Open a signed-in Now We Wait tab with an Alliance to enable logging.';
  clear.disabled = busy || !Object.hasOwn(channels, channel) || !view?.rows.some(row => row.channel === channel);
}

async function request(type, fields = {}) {
  if (busy) {
    if (type === 'chat-history-read' && !fields.capture) refreshPending = true;
    return;
  }
  busy = true;
  render();
  try {
    const reply = await chrome.runtime.sendMessage({ type, ...fields });
    if (!reply || reply.error) throw new Error(reply?.error || 'Chat history is unavailable.');
    view = reply;
    if (view.connected === false) status.textContent = 'Open a signed-in game tab to record new messages.';
    else if (view.checkedAt) status.textContent = 'Last checked ' + timeFormat.format(view.checkedAt);
    else status.textContent = 'Open a signed-in game tab to start chat history.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    render();
    if (refreshPending) {
      refreshPending = false;
      void request('chat-history-read');
    }
  }
}

for (const filter of filters) {
  filter.addEventListener('click', () => {
    channel = filter.dataset.channel;
    for (const button of filters) button.setAttribute('aria-pressed', String(button === filter));
    limit = 100;
    render();
  });
}
for (const input of [search, dateRange]) input.addEventListener('input', () => {
  limit = 100;
  render();
});
more.addEventListener('click', () => {
  limit += 100;
  render();
});
consent.addEventListener('change', () =>
  void request('chat-history-consent', { enabled: consent.checked, identity: view?.identity }));
clear.addEventListener('click', () => {
  if (channels[channel] && confirm('Clear saved ' + channels[channel] + ' messages from this device?')) {
    void request('chat-history-clear', { channel, identity: view?.identity });
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.chatArchiveV1) void request('chat-history-read');
});
void request('chat-history-read', {capture: true});
