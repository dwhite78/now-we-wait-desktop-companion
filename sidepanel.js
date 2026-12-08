const toggle = document.querySelector('#alerts');
const combatToggle = document.querySelector('#combat-analysis-enabled');
const plannerToggle = document.querySelector('#production-planner-enabled');
const sort = document.querySelector('#factory-sort');
const status = document.querySelector('#ready-status');
const feedback = document.querySelector('#feedback');
const list = document.querySelector('#factories');
const countdown = document.querySelector('#refresh-countdown');
const panelPollMs = 5000;
const quantityFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });
const statusGroups = [
  { key: 'inputs', label: 'Batch ready', open: true },
  { key: 'ready', label: 'Ready to start', open: true },
  { key: 'attention', label: 'Needs attention', open: false },
  { key: 'running', label: 'Running', open: false }
];
const groupOpen = new Map();
const lastChecked = document.querySelector('#last-checked');
const machineTypes = ['refinery', 'foundry', 'workshop', 'fab'];
const machineNameOrder = new Intl.Collator(undefined, { numeric: true });
const batchReadyPriority = { ready: 0, inputs: 1 };
let tabId;
let signature;
let refreshing = false;
let currentSnapshot;
let nextRefreshAt;
let nextPollAt;
let pollTimeout;

function updateCountdown() {
  const deadline = nextRefreshAt ?? nextPollAt;
  const remaining = Math.ceil((deadline - Date.now()) / 1000);
  const text = remaining > 0 ? (nextRefreshAt ? 'Refresh in ' : 'Retry in ') + remaining + 's' : 'Checking…';
  if (countdown.textContent !== text) countdown.textContent = text;
}

async function openBuilding(key) {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'open-industry-building', tabId, key });
    if (response?.opened) {
      feedback.textContent = '';
      return;
    }
  } catch {
    // The original game tab may have closed since the list was rendered.
  }
  feedback.textContent = 'Could not open that building in the game tab.';
  await refreshBuildings();
}

function rowState(factory) {
  if (factory.state === 'Idle') return { tone: 'idle', label: 'Idle', rank: 4 };
  if (factory.state === 'Running') return { tone: 'running', label: 'Running', rank: 1 };
  if (factory.state === 'Ready' && factory.availableRuns > 0) {
    return { tone: 'ready', label: 'Ready to start', rank: 0 };
  }
  const wait = factory.waitingFor?.toLowerCase() ?? '';
  const missingInput = factory.materials?.some(material =>
    wait.startsWith('waiting for ' + material.name.toLowerCase())
  ) || /^waiting (?:for|on) (?:inputs?|materials?)\b/.test(wait);
  const confirmedShortage = factory.state === 'Ready' && factory.availableRuns === 0 &&
    factory.materials?.some(material => material.shortOnStock);
  if (missingInput || confirmedShortage) return { tone: 'inputs', label: 'Waiting on inputs', rank: 2 };
  if (factory.state === 'Ready') return { tone: 'neutral', label: 'Check materials', rank: 2 };
  if (wait.startsWith('stopped:')) return { tone: 'neutral', label: 'Order stopped', rank: 3 };
  if (factory.state === 'Waiting') return { tone: 'neutral', label: 'Waiting', rank: 3 };
  return { tone: 'neutral', label: 'Standing order', rank: 3 };
}

function compareRows(a, b) {
  if (sort.value === 'type') {
    return machineTypes.indexOf(a.factory.facility) - machineTypes.indexOf(b.factory.facility) ||
      machineNameOrder.compare(a.factory.name, b.factory.name);
  }
  if (sort.value === 'ready') {
    const priority = (batchReadyPriority[a.state.tone] ?? 2) - (batchReadyPriority[b.state.tone] ?? 2);
    if (priority) return priority;
  }
  if (sort.value === 'idle' || sort.value === 'running') {
    const priority = Number(b.state.tone === sort.value) - Number(a.state.tone === sort.value);
    if (priority) return priority;
  }
  return a.state.rank - b.state.rank;
}

function dataLine(label, value) {
  const line = document.createElement('div');
  const term = document.createElement('dt');
  const description = document.createElement('dd');
  term.textContent = label;
  description.textContent = value;
  line.append(term, description);
  return line;
}

function factoryRow(factory, state, isOpen) {
  const row = document.createElement('li');
  const disclosure = document.createElement('details');
  const bar = document.createElement('summary');
  const name = document.createElement('span');
  const stateLabel = document.createElement('span');
  const tray = document.createElement('div');
  const facts = document.createElement('dl');
  const link = document.createElement('button');

  disclosure.open = isOpen;
  disclosure.dataset.key = factory.key;
  bar.className = 'factory-bar';
  name.className = 'factory-name';
  name.textContent = factory.name;
  stateLabel.className = 'factory-state';
  stateLabel.textContent = state.label;
  bar.append(name);
  if (state.tone === 'ready' && factory.nextRecipe) {
    stateLabel.textContent = factory.nextRecipe;
    bar.append(stateLabel);
  } else if (!['inputs', 'ready', 'running'].includes(state.tone)) {
    bar.append(stateLabel);
  }
  tray.className = 'factory-tray';

  if (factory.currentRecipe) facts.append(dataLine('Running recipe', factory.currentRecipe));
  const output = factory.queuedOutput.map(item =>
    item.quantity === null ? item.name + ' (quantity unavailable)' : item.quantity + ' × ' + item.name
  );
  facts.append(dataLine('Queued output', output.join(', ') || (factory.state === 'Running' ? 'Unavailable' : 'None')));
  if (factory.waitingFor) facts.append(dataLine('Order status', factory.waitingFor));
  if (factory.nextRecipe && factory.nextRecipe !== factory.currentRecipe) {
    facts.append(dataLine('Next run recipe', factory.nextRecipe));
  }
  for (const material of factory.materials ?? []) {
    const stock = material.stock === null ? 'Stock unavailable' : material.stock + ' in stock';
    const perRun = material.perRun === null ? 'Per-run amount unavailable' : material.perRun + ' per run';
    facts.append(dataLine(material.name, stock + ' · ' + perRun));
  }
  if (factory.state === 'Idle') {
    facts.append(dataLine('Recipe', 'No job or standing order'));
  } else {
    if (factory.materials === null) facts.append(dataLine('Materials', 'Unavailable'));
    facts.append(dataLine('Runs available', factory.availableRuns ?? 'Unavailable'));
  }

  link.type = 'button';
  link.className = 'factory-link';
  link.textContent = 'Open building';
  link.setAttribute('aria-label', 'Open ' + factory.name + ' in the game tab');
  link.addEventListener('click', () => void openBuilding(factory.key));
  tray.append(facts, link);
  if (state.tone === 'inputs') {
    const trigger = document.createElement('button');
    const heading = document.createElement('strong');
    const cardId = 'missing-inputs-' + factory.key;
    const shortfalls = (factory.materials ?? []).filter(material => material.shortOnStock);
    row.className = 'blocked-factory';
    row.dataset.key = factory.key;
    trigger.type = 'button';
    trigger.className = 'inputs-trigger';
    trigger.textContent = 'Waiting on inputs';
    trigger.setAttribute('aria-label', 'Waiting on inputs for ' + factory.name);
    tray.id = cardId;
    tray.classList.add('inputs-card');
    tray.setAttribute('role', 'group');
    tray.setAttribute('aria-label', 'Missing inputs for ' + factory.name);
    heading.textContent = factory.name;
    tray.prepend(heading);

    const shortage = document.createElement('p');
    shortage.className = 'input-shortfall';
    shortage.textContent = shortfalls.length ? 'Missing ' + shortfalls.map(material => {
      const unit = material.perRun?.match(/[^\d.,\s]+$/)?.[0];
      return Number.isFinite(material.shortfall)
        ? quantityFormat.format(material.shortfall) + (unit ? ' ' + unit : '') + ' of ' + material.name
        : material.name;
    }).join(', ') + ' for the next run.' : factory.waitingFor || 'Input quantities unavailable.';
    heading.after(shortage);

    if (typeof tray.showPopover === 'function') {
      tray.setAttribute('popover', 'auto');
      trigger.setAttribute('popovertarget', cardId);
      trigger.addEventListener('click', () => {
        tray.style.setProperty('--trigger-bottom', trigger.getBoundingClientRect().bottom + 'px');
      });
    } else {
      tray.hidden = true;
      trigger.setAttribute('aria-controls', cardId);
      trigger.setAttribute('aria-expanded', 'false');
      trigger.addEventListener('click', () => {
        tray.hidden = !tray.hidden;
        trigger.setAttribute('aria-expanded', String(!tray.hidden));
      });
    }
    row.append(name, trigger, tray);
  } else {
    disclosure.append(bar, tray);
    row.append(disclosure);
  }
  return row;
}

function render(snapshot) {
  currentSnapshot = snapshot;
  lastChecked.textContent = snapshot ?
    'Last checked ' + new Date(snapshot.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';
  const factories = snapshot?.factories ?? [];
  const nextSignature = JSON.stringify([tabId, sort.value, !!snapshot, factories]);
  if (signature === nextSignature) return;
  signature = nextSignature;

  const focused = document.activeElement;
  const focusedKey = focused?.closest('[data-key]')?.dataset.key;
  const focusedGroup = focused?.closest('[data-group]')?.dataset.group;
  const openKeys = new Set([...list.querySelectorAll('details[data-key][open]')].map(row => row.dataset.key));
  const openInput = [...list.querySelectorAll('.inputs-card')].find(card =>
    typeof card.showPopover === 'function' ? card.matches(':popover-open') : !card.hidden
  )?.id;
  const rows = factories.map(factory => ({ factory, state: rowState(factory) })).sort(compareRows);
  status.hidden = rows.length > 0;
  status.textContent = snapshot ? 'No Industry buildings found.' :
    'Could not check Industry. Keep a signed-in game tab open.';

  const groups = statusGroups.map(group => {
    const disclosure = document.createElement('details');
    const summary = document.createElement('summary');
    const count = document.createElement('span');
    const items = document.createElement('ul');
    const matching = rows.filter(({ state }) => group.key ===
      (['inputs', 'ready', 'running'].includes(state.tone) ? state.tone : 'attention'));
    disclosure.className = 'status-group';
    disclosure.dataset.group = group.key;
    disclosure.open = groupOpen.get(group.key) ?? group.open;
    disclosure.addEventListener('toggle', () => {
      if (disclosure.isConnected) groupOpen.set(group.key, disclosure.open);
      if (!disclosure.open && typeof HTMLElement.prototype.hidePopover === 'function') {
        items.querySelector('.inputs-card:popover-open')?.hidePopover();
      }
    });
    summary.textContent = group.label + ' ';
    count.className = 'group-count';
    count.textContent = matching.length;
    summary.append(count);
    items.append(...matching.map(({ factory, state }) => factoryRow(factory, state, openKeys.has(String(factory.key)))));
    disclosure.hidden = matching.length === 0;
    disclosure.append(summary, items);
    return disclosure;
  });
  list.replaceChildren(...groups);
  list.hidden = rows.length === 0;

  if (openInput) {
    const card = document.getElementById(openInput);
    const trigger = card?.previousElementSibling;
    if (trigger?.getClientRects().length) trigger.click();
  }
  if (focusedKey || focusedGroup) {
    const replacement = [...list.querySelectorAll('[data-key]')].find(row => row.dataset.key === focusedKey);
    const group = replacement?.closest('[data-group]') ??
      groups.find(item => item.dataset.group === focusedGroup && !item.hidden);
    const control = focused.matches('.factory-link') ? replacement?.querySelector('.factory-link') :
      replacement?.querySelector('summary, .inputs-trigger');
    (control?.getClientRects().length ? control :
      group?.firstElementChild ?? list.querySelector('.status-group:not([hidden]) > summary'))?.focus({ preventScroll: true });
  }
}

async function refreshBuildings() {
  if (refreshing) return;
  refreshing = true;
  clearTimeout(pollTimeout);
  nextPollAt = undefined;
  updateCountdown();
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    const preferred = active?.url?.startsWith('https://now-we-wait.nl/') ? active.id : tabId;
    const response = await chrome.runtime.sendMessage({ type: 'industry-status', tabId: preferred, includePlanner: productionPlanner.wantsLiveData() });
    if (response?.tabId !== tabId) list.replaceChildren();
    tabId = response?.tabId;
    nextRefreshAt = response?.nextRefreshAt ?? null;
    render(response?.snapshot ?? null);
    productionPlanner.update(response?.snapshot?.planner ?? null);
  } catch {
    nextRefreshAt = null;
    render(null);
    productionPlanner.update(null);
    status.hidden = false;
    status.textContent = 'Could not connect to this game tab. Check site access and reopen the side panel.';
    signature = undefined;
  } finally {
    refreshing = false;
    const now = Date.now();
    nextPollAt = nextRefreshAt > now ? Math.min(now + panelPollMs, nextRefreshAt) : now + panelPollMs;
    pollTimeout = setTimeout(() => void refreshBuildings(), nextPollAt - now);
    updateCountdown();
  }
}

toggle.addEventListener('change', async () => {
  const enabled = toggle.checked;
  toggle.disabled = true;
  try {
    await chrome.storage.local.set({ alertsEnabled: enabled });
    feedback.textContent = '';
  } catch {
    toggle.checked = !enabled;
    feedback.textContent = 'Could not save your alert setting.';
  } finally {
    toggle.disabled = false;
    toggle.focus();
  }
});

sort.addEventListener('change', async () => {
  render(currentSnapshot);
  try {
    await chrome.storage.local.set({ factorySort: sort.value });
    feedback.textContent = '';
  } catch {
    feedback.textContent = 'Could not save your sort preference.';
  }
});

const moduleSwitches = { combatAnalysisEnabled: combatToggle, productionPlannerEnabled: plannerToggle };

function applyModuleSetting(key, enabled) {
  moduleSwitches[key].checked = enabled;
  if (key === 'productionPlannerEnabled') productionPlanner.enable(enabled);
}

for (const [key, input] of Object.entries(moduleSwitches)) {
  input.addEventListener('change', async () => {
    const enabled = input.checked;
    try {
      await chrome.storage.local.set({ [key]: enabled });
      feedback.textContent = '';
    } catch {
      applyModuleSetting(key, !enabled);
      feedback.textContent = 'Could not save the module setting.';
    }
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const key of Object.keys(moduleSwitches)) {
    if (changes[key]) applyModuleSetting(key, changes[key].newValue !== false);
  }
});

async function initialize() {
  try {
    const settings = await chrome.storage.local.get(['alertsEnabled', 'factorySort', ...Object.keys(moduleSwitches)]);
    const { alertsEnabled = true, factorySort } = settings;
    for (const [key, input] of Object.entries(moduleSwitches)) {
      applyModuleSetting(key, settings[key] !== false);
      input.disabled = false;
    }
    toggle.checked = alertsEnabled;
    toggle.disabled = false;
    if ([...sort.options].some(option => option.value === factorySort)) sort.value = factorySort;
  } catch {
    feedback.textContent = 'Could not load your alert setting.';
  }
  await refreshBuildings();
  setInterval(updateCountdown, 250);
}

void initialize();
