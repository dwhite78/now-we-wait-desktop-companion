const productionPlanner = (() => {
  const panel = document.querySelector('#planner');
  const itemSelect = panel.querySelector('#planner-item');
  const quantityInput = panel.querySelector('#planner-quantity');
  const contractButton = panel.querySelector('#planner-contract');
  const status = panel.querySelector('#planner-status');
  const results = panel.querySelector('#planner-results');
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
  let catalog;
  let loading;
  let live;
  let selectedRecipe;
  let enabled = false;

  const showQuantity = (quantity, unit) => format.format(quantity) + (unit === 'm3' ? ' m³' : '');
  const roundUp = value => Math.ceil(Number(value.toPrecision(12)));
  const duration = seconds => {
    const total = Math.ceil(seconds);
    if (!Number.isSafeInteger(total) || total < 0) return 'Unavailable';
    const units = [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']];
    return units.map(([size, label], index) => {
      const count = Math.floor(total / size) % (index ? units[index - 1][0] / size : Infinity);
      return count ? count + label : '';
    }).filter(Boolean).join(' ') || '0s';
  };

  function listLine(parent, text) {
    const li = document.createElement('li');
    li.textContent = text;
    parent.append(li);
    return li;
  }

  function paragraph(text) {
    const p = document.createElement('p');
    p.textContent = text;
    results.append(p);
  }

  function selectItem(id, quantity) {
    itemSelect.value = id;
    quantityInput.value = String(Number(quantity.toPrecision(12)));
    selectedRecipe = null;
    render();
  }

  function render() {
    if (!enabled || !panel.open || !catalog) return;
    results.replaceChildren();
    const objective = live?.objective;
    contractButton.disabled = !objective;
    const id = itemSelect.value;
    const item = catalog.items[id];
    const target = quantityInput.valueAsNumber;
    if (!item || !Number.isFinite(target) || target <= 0 || target > Number.MAX_SAFE_INTEGER) {
      paragraph('Enter a positive output target.');
      return;
    }
    if (!['ore', 'refined material'].includes(item.kind) && !Number.isInteger(target)) {
      paragraph('Enter a whole number of items.');
      return;
    }
    if (!item.producerRecipeIds.length) {
      const sources = [item.mining?.homeSeam, ...item.mining?.asteroidBelts ?? []].filter(Boolean);
      paragraph(sources.length ? 'Mining sources · ' + sources.join(', ') : 'Mining sources unavailable.');
      return;
    }

    const recipeId = item.producerRecipeIds.includes(selectedRecipe) ? selectedRecipe : item.producerRecipeIds[0];
    if (item.producerRecipeIds.length > 1) {
      const label = document.createElement('label');
      label.textContent = 'Recipe source ';
      const select = document.createElement('select');
      for (const sourceId of item.producerRecipeIds) {
        select.add(new Option(catalog.recipes[sourceId].label, sourceId));
      }
      select.value = recipeId;
      select.addEventListener('change', () => {
        selectedRecipe = select.value;
        render();
        results.querySelector('select')?.focus();
      });
      label.append(select);
      results.append(label);
    }

    const recipe = catalog.recipes[recipeId];
    const result = recipe.outputs.find(output => output.itemId === id);
    const quote = live?.recipes.find(entry => entry.facility === recipe.machineId && entry.name === recipe.label);
    const inventory = live?.inventory ? new Map(live.inventory) : null;
    const effectiveYield = output => {
      const liveOutput = quote?.outputs.find(([key]) => key === output.itemId)?.[1];
      if (!Number.isFinite(liveOutput) || liveOutput <= 0) return output.quantity;
      return output.unit === 'm3' ? liveOutput / 1_000_000 : liveOutput;
    };
    const runs = roundUp(target / effectiveYield(result));
    if (!Number.isSafeInteger(runs)) {
      paragraph('This target requires too many runs to estimate.');
      return;
    }
    const outputs = recipe.outputs.map(output =>
      showQuantity(effectiveYield(output) * runs, output.unit) + ' ' + catalog.items[output.itemId].name
    );
    paragraph(recipe.label + ' · ' + catalog.machines[recipe.machineId].name);
    paragraph(format.format(runs) + (runs === 1 ? ' run produces ' : ' runs produce ') + outputs.join(' + '));

    if (Number.isFinite(quote?.effective) && quote.effective > 0) {
      const speed = Number.isFinite(quote.speed) && quote.speed > 0 ? ' · +' + format.format(quote.speed) + '% speed' : '';
      paragraph('Effective batch time · ' + duration(quote.effective * runs) + speed);
    } else {
      paragraph('Effective batch time unavailable. Check the factory preview.');
    }
    if (Number.isInteger(quote?.max) && quote.max >= 0) {
      paragraph('Current factory limit · ' + format.format(quote.max) + ' runs');
    }
    for (const entry of live?.schedule ?? []) {
      if (!quote || entry.key !== quote.key) continue;
      const finish = Date.parse(entry.finishesAt);
      const ready = Date.parse(entry.readyAt);
      if (Number.isFinite(finish)) paragraph(entry.machine + ' finishes at ' + new Date(finish).toLocaleTimeString());
      else if (entry.blocker) paragraph(entry.machine + ' · ' + entry.blocker);
      else if (Number.isFinite(ready)) paragraph(entry.machine + ' ready at ' + new Date(ready).toLocaleTimeString());
    }

    const inputs = document.createElement('ul');
    inputs.setAttribute('aria-label', 'Required inputs');
    for (const input of recipe.inputs) {
      const required = Number((input.quantity * runs).toPrecision(12));
      const owned = inventory ? inventory.get(input.itemId) ?? 0 : null;
      const missing = owned === null ? null : Math.max(0, Number((required - owned).toFixed(6)));
      const ingredient = catalog.items[input.itemId];
      const row = listLine(inputs, showQuantity(required, input.unit) + ' ' + ingredient.name +
        (missing === null ? ' · stock unavailable' :
          ' · ' + showQuantity(owned, input.unit) + ' in stock' +
          (missing > 0 ? ' · ' + showQuantity(missing, input.unit) + ' short' : '')));
      const link = document.createElement('button');
      link.type = 'button';
      link.textContent = 'Plan ' + ingredient.name;
      link.addEventListener('click', () => {
        selectItem(input.itemId, missing || required);
        itemSelect.focus();
      });
      row.append(' ', link);
    }
    results.append(inputs);
  }

  async function loadCatalog() {
    if (catalog || loading) return;
    loading = true;
    try {
      const response = await fetch(chrome.runtime.getURL('industry-production-chains.json'));
      if (!response.ok) throw new Error('Catalog unavailable');
      catalog = await response.json();
      const items = Object.entries(catalog.items).sort(([, a], [, b]) => a.name.localeCompare(b.name));
      const kinds = [...new Set(items.map(([, item]) => item.kind))];
      for (const kind of kinds) {
        const group = document.createElement('optgroup');
        group.label = kind[0].toUpperCase() + kind.slice(1);
        for (const [id, item] of items.filter(([, item]) => item.kind === kind)) {
          group.append(new Option(item.name, id));
        }
        itemSelect.append(group);
      }
      itemSelect.value = 'iron_bar';
      status.textContent = '';
      render();
    } catch {
      status.textContent = 'The packaged recipe catalog could not be loaded.';
    } finally {
      loading = false;
    }
  }

  panel.addEventListener('toggle', () => {
    if (enabled && panel.open) {
      void loadCatalog();
      void refreshBuildings();
    }
  });
  itemSelect.addEventListener('change', () => {
    selectedRecipe = null;
    status.textContent = '';
    render();
  });
  quantityInput.addEventListener('input', () => {
    status.textContent = '';
    render();
  });
  contractButton.addEventListener('click', () => {
    const match = live?.objective?.match(/^Make\s+([\d,]+(?:\.\d+)?)\s*([kmbt])?\s+(?:m³\s+)?(.+)$/i);
    const id = match && Object.keys(catalog.items).find(
      key => catalog.items[key].name.toLowerCase() === match[3].trim().toLowerCase()
    );
    const multiplier = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[match?.[2]?.toLowerCase()] ?? 1;
    const quantity = match ? Number(match[1].replaceAll(',', '')) * multiplier : 0;
    if (!id || !Number.isFinite(quantity) || quantity <= 0) {
      status.textContent = 'Could not read a Production contract target from the game sidebar.';
      return;
    }
    selectItem(id, quantity);
    status.textContent = 'Using the displayed contract target. Check current progress and any rounding before planning the remainder.';
  });

  return {
    wantsLiveData: () => enabled && panel.open,
    enable(value) {
      enabled = value;
      panel.hidden = !value;
      if (!value) {
        live = null;
        panel.open = false;
        results.replaceChildren();
        status.textContent = '';
      }
    },
    update(value) {
      if (!enabled || !panel.open || JSON.stringify(value) === JSON.stringify(live)) return;
      const focus = results.contains(document.activeElement);
      live = value;
      render();
      if (focus) itemSelect.focus();
    }
  };
})();
