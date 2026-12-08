// Live BoostFormulas-BhMsPoGz.js and useBoosts-BhTfTNST.js, verified 2026-12-07.
function debrisStepCost(level, recyclingPlant) {
  const price = (150 + 10 * level) * .995 ** recyclingPlant;
  const rounded = Math.round(price);
  return price % 1 === .5 && rounded % 2 !== 0 ? rounded - 1 : rounded;
}

function debrisPriceTable(level, plant, balance, quoteAmount) {
  const totals = [0];
  for (let amount = 1; amount <= 1_000_000; amount++) {
    const total = totals[amount - 1] + debrisStepCost(level + amount - 1, plant);
    totals.push(total);
    if (amount >= quoteAmount && total > balance) break;
  }
  return totals;
}

// ShipUpgradesView uses the geometric bulk quote and adds gains by 1,000-purchase blocks.
function shipCreditQuote(level, amount) {
  const growth = 1.0004;
  return amount ? 17_500 * growth ** level * (growth ** amount - 1) / (growth - 1) : 0;
}

function shipCreditPriceTable(level, balance, quoteAmount) {
  const totals = [0];
  for (let amount = 1; amount <= 1_000_000; amount++) {
    const price = Math.ceil(shipCreditQuote(level, amount));
    totals.push(price);
    if (amount >= quoteAmount && price > balance) break;
  }
  return totals;
}

function shipCreditGain(name, level, amount) {
  const [first, step] = name === 'base damage' ? [100, 10] : [50, 6];
  let gain = 0;
  for (let remaining = amount; remaining > 0;) {
    const block = Math.floor(level / 1000);
    const purchases = Math.min(remaining, (block + 1) * 1000 - level);
    gain += purchases * (first + step * block);
    remaining -= purchases;
    level += purchases;
  }
  return gain;
}

function affordableDebrisLevels(totals, budget) {
  let low = 0;
  let high = totals.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (totals[mid] <= budget) low = mid;
    else high = mid;
  }
  return low;
}

async function findUpgradeAllocation({ cards, balance, estimate, signal, stages = 4 }) {
  const width = 4;
  const cache = new Map();
  const empty = { quantities: cards.map(() => 0), cost: 0 };
  let beam = [empty];
  const compare = (a, b) => (b.result?.xpPerHour ?? 0) - (a.result?.xpPerHour ?? 0) ||
    (b.result?.cutoffId ?? 0) - (a.result?.cutoffId ?? 0) || a.cost - b.cost;

  function extend(allocation, limit) {
    return cards.flatMap((card, index) => {
      const oldAmount = allocation.quantities[index];
      const otherCost = allocation.cost - card.totals[oldAmount];
      const amount = affordableDebrisLevels(card.totals, limit - otherCost);
      if (amount <= oldAmount) return [];
      const quantities = [...allocation.quantities];
      quantities[index] = amount;
      return [{ quantities, cost: otherCost + card.totals[amount] }];
    });
  }

  async function screen(candidate) {
    const key = candidate.quantities.join(',');
    if (!cache.has(key)) {
      signal.throwIfAborted();
      const result = await estimate(candidate.quantities, true);
      cache.set(key, { ...candidate, result });
    }
    return cache.get(key);
  }

  for (let step = 1; step <= stages; step++) {
    const limit = Math.floor(balance * step / stages);
    const candidates = [...beam, ...beam.flatMap(plan => extend(plan, limit))];
    const screened = new Map();
    for (const candidate of candidates) {
      if (!candidate.cost) continue;
      const evaluated = await screen(candidate);
      screened.set(evaluated.quantities.join(','), evaluated);
    }
    beam = [...screened.values()].sort(compare).slice(0, width);
    if (!beam.length) beam = [empty];
  }

  // Keep full-budget single-card alternatives in the search even if the beam dropped them early.
  for (const candidate of extend(empty, balance)) await screen(candidate);
  const finalists = [...cache.values()].sort(compare).slice(0, width);
  const verified = [];
  for (const candidate of finalists) {
    signal.throwIfAborted();
    const result = await estimate(candidate.quantities, false);
    if (result) verified.push({ ...candidate, result });
  }
  signal.throwIfAborted();
  return verified.sort(compare);
}
