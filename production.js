// These functions are serialized by chrome.scripting and run in the game's main world.
async function readProduction(includePlanner = false) {
  if (location.origin !== 'https://now-we-wait.nl') return null;
  const services = document.querySelector('#app')?.__vue_app__?._context?.provides;
  const service = services?.productionService;
  if (typeof service?.getProduction !== 'function') return null;
  const data = await service.getProduction();
  if (!Array.isArray(data?.Factories)) return null;
  const names = { refinery: 'Refinery', foundry: 'Foundry', workshop: 'Workshop', fab: 'Manufacturing plant' };
  const recipes = new Map((data.Recipes ?? []).map(recipe => [recipe.Key, recipe]));
  const inventoryReader = services.commoditiesService;
  let inventory = null;
  if (recipes.size && typeof inventoryReader?.getInventory === 'function') {
    try {
      const items = await inventoryReader.getInventory();
      if (Array.isArray(items)) inventory = new Map(items.map(item => [item.Key, item]));
    } catch {
      // Production remains useful when the separate inventory read fails.
    }
  }

  function quantity(item) {
    if (typeof item?.Display === 'string' && item.Display.length) return item.Display;
    return Number.isFinite(item?.Quantity) && !item.Fractional ? String(item.Quantity) : null;
  }

  const buildings = [];
  const factories = [];
  for (const factory of data.Factories) {
    const { ID, Facility, Number: number, Job, Order } = factory;
    if (!Object.hasOwn(names, Facility) || !Number.isSafeInteger(ID)) continue;
    const building = {
      key: ID,
      name: Number.isSafeInteger(number) ? names[Facility] + ' ' + number : names[Facility],
      facility: Facility
    };
    const ready = !Job && !!Order?.ReadyAt && !Order.WaitingFor;
    const next = Order ?? Job;
    const recipe = recipes.get(next?.Recipe);
    const availableRuns = Number.isSafeInteger(recipe?.MaximumRuns) && recipe.MaximumRuns >= 0 ? recipe.MaximumRuns : null;
    if (ready && availableRuns > 0) buildings.push(building);

    factories.push({
      ...building,
      state: Job ? 'Running' : ready ? 'Ready' : Order?.WaitingFor ? 'Waiting' : Order ? 'Standing order' : 'Idle',
      waitingFor: typeof Order?.WaitingFor === 'string' ? Order.WaitingFor : null,
      currentRecipe: Job?.RecipeName ?? null,
      nextRecipe: recipe?.Name ?? next?.RecipeName ?? null,
      availableRuns,
      queuedOutput: (Job?.Outputs ?? []).map(item => ({ name: item.Name, quantity: quantity(item) })),
      materials: recipe?.Inputs?.map(input => {
        const stock = inventory?.get(input.Key);
        const shortOnStock = Number.isFinite(stock?.Quantity) && Number.isFinite(input.Quantity) &&
          stock.Quantity < input.Quantity;
        return {
          name: input.Name,
          stock: quantity(stock),
          perRun: quantity(input),
          shortOnStock,
          shortfall: shortOnStock ? Number((input.Quantity - stock.Quantity).toPrecision(12)) : null
        };
      }) ?? null
    });
  }
  const snapshot = { checkedAt: Date.now(), buildings, factories };
  if (includePlanner) {
    const contract = [...document.querySelectorAll('.contract-status .status-row')].find(
      row => row.querySelector('.kind')?.textContent.trim() === 'Production'
    );
    snapshot.planner = {
      objective: contract?.querySelector('.objective')?.textContent.trim() || null,
      inventory: inventory ? [...inventory.values()].filter(
        item => typeof item.Key === 'string' && Number.isFinite(item.Quantity) && item.Quantity >= 0
      ).map(item => [item.Key, item.Fractional ? item.Quantity / 1_000_000 : item.Quantity]) : null,
      recipes: [...recipes.values()].map(recipe => ({
        name: recipe.Name,
        facility: recipe.Facility,
        base: recipe.SecondsPerRun,
        effective: recipe.EffectiveSecondsPerRun,
        speed: recipe.SpeedPercent,
        max: recipe.MaximumRuns,
        outputs: (recipe.Outputs ?? []).filter(item => Number.isFinite(item.Quantity)).map(
          item => [item.Key, item.Quantity]
        ),
        key: recipe.Key
      })),
      schedule: data.Factories.flatMap(factory => [factory.Job, factory.Order].filter(Boolean).map(
        work => ({ key: work.Recipe, machine: names[factory.Facility] + ' ' + factory.Number,
          finishesAt: work.FinishesAt, readyAt: work.ReadyAt, blocker: work.WaitingFor })
      ))
    };
  }
  return snapshot;
}

async function revealFactory(factoryId, path) {
  function findCard(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.factory?.ID === factoryId && node.el?.matches?.('.factory-card')) return node.el;
    if (node.component) {
      const match = findCard(node.component.subTree);
      if (match) return match;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const match = findCard(child);
        if (match) return match;
      }
    }
    return null;
  }

  for (let attempt = 0; attempt < 40; attempt++) {
    if (location.origin !== 'https://now-we-wait.nl' || location.pathname !== path) return false;
    const card = findCard(document.querySelector('#app')?._vnode);
    if (card) {
      const highlightId = 'now-we-wait-companion-factory-highlight';
      const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'instant' : 'auto' });
      for (const animation of card.getAnimations()) {
        if (animation.id === highlightId) animation.cancel();
      }
      const glow = 'inset 0 0 0 2px #5eead4, 0 0 14px 3px rgb(45 212 191 / 65%)';
      card.animate([
        { boxShadow: glow, offset: 0 },
        { boxShadow: glow, offset: 0.65 },
        { boxShadow: getComputedStyle(card).boxShadow, offset: 1 }
      ], { id: highlightId, duration: 3000, easing: reducedMotion ? 'steps(1, end)' : 'ease-out' });
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}
