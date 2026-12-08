// Loaded in the same isolated world as Combat Analysis.
function createUpgradeAdvice({ readSnapshot, simulate, getThreshold }) {
  const maxAge = 120_000;
  const quotesSettle = 450;
  const nearTie = .01;
  const routes = new Set(['/boosts/ship', '/boosts/space-debris']);
  const models = {
    'base damage': { stat: 'damage', key: 'avgDamage', sum: true },
    'base armor': { stat: 'armor', key: 'armor', sum: true },
    'critical hit chance': { stat: 'critical-hit-chance', key: 'critFrac', fraction: true },
    'critical hit damage': { stat: 'critical-hit-damage', key: 'critDmgMult', fraction: true },
    'multi-hit chance': { stat: 'multi-hit-chance', key: 'multiFrac', fraction: true },
    'max hitpoints': { stat: 'hitpoints', key: 'maxHp' },
    'accuracy boost': { stat: 'accuracy', key: 'accuracy' },
    'evasion boost': { stat: 'evasion', key: 'evasion' },
    'weapons mastery boost': { stat: 'damage', key: 'avgDamage' },
    'armor mastery boost': { stat: 'armor', key: 'armor' }
  };
  let bar, status, preview, recommendation, alternatives, host, snapshot, snapshotRead, timer, expires, job, layout;
  let workKey = '', levels = new Map(), lastRoute, retryAfter = 0;
  let optimizerActive = false;
  const results = new Map();
  const selections = new Map();
  const nfmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  const value = text => {
    const match = text.trim().match(/^([\d,]+(?:\.\d+)?)\s*([kmbt])?$/i);
    if (!match) return NaN;
    return Number(match[1].replaceAll(',', '')) * ({k: 1e3, m: 1e6, b: 1e9, t: 1e12}[
      match[2]?.toLowerCase()
    ] ?? 1);
  };

  const compact = new Intl.NumberFormat('en-US', {notation: 'compact', maximumFractionDigits: 2});
  const currencyScale = {k: 1e3, m: 1e6, b: 1e9, t: 1e12};

  function displayRounding(text) {
    const precision = text.trim().match(/(?:\.(\d+))?\s*([kmbt])$/i);
    return precision ? currencyScale[precision[2].toLowerCase()] / 2 / 10 ** (precision[1]?.length ?? 0) : 0;
  }

  function quote(card) {
    const name = card.querySelector('.boost-title')?.innerText.trim().toLowerCase();
    const model = models[name];
    if (!model) return null;
    const lines = card.innerText.split('\n').map(line => line.trim());
    const level = lines.find(line => /^Current level:/i.test(line));
    const cost = lines.find(line => /^Cost:/i.test(line))?.match(/^Cost:\s*([\d,.]+\s*[kmbt]?)\s*(credits|space debris)$/i);
    const gain = lines.find(line => /^Gain:/i.test(line))?.match(/^Gain:\s*\+([\d,.]+\s*[kmbt]?)(%)?(?:\s*\((?:the next purchase gives\s+\+[\d,.]+\s*[kmbt]?%?|\+[\d,.]+%\s+per\s+level)\))?$/i);
    const input = card.querySelector('.boost-amount-input');
    const buy = [...card.querySelectorAll('button')].find(element => /^Buy\s/i.test(element.innerText.trim()));
    const amount = input ? value(input.value) : NaN;
    const displayedBuyAmount = buy ? value(buy.innerText.replace(/^Buy\s+/i, '')) : NaN;
    if (!level || !cost || !gain || !Number.isSafeInteger(amount) || amount <= 0 || amount !== displayedBuyAmount ||
        Boolean(gain[2]) === Boolean(model.sum)) return { card, name, level, ready: false };
    const price = value(cost[1]);
    const increase = value(gain[1]);
    if (!(price > 0 && increase > 0)) return { card, name, level, ready: false };
    const affordable = !buy.disabled && buy.getAttribute('aria-disabled') !== 'true';
    const currency = cost[2].toLowerCase();
    const rounding = displayRounding(cost[1]);
    return { card, name, level, price, increase, affordable, amount, currency, rounding, ready: true,
      gainRounding: displayRounding(gain[1]),
      key: JSON.stringify([name, level, amount, price, increase, affordable, currency, rounding]) };
  }

  function upgradedPlayer(base, option) {
    const model = models[option.name];
    const row = base.combat.Stats.find(stat => stat.Stat === model.stat);
    const current = base.player[model.key];
    if (!row || !Number.isFinite(current) || !Array.isArray(row.Factors) || !Array.isArray(row.Sums)) return null;
    let gain;
    if (model.sum) {
      if (!row.Sums.some(part => part.Source === 'ship-upgrades')) return null;
      gain = option.increase * row.Factors.reduce((product, factor) => product * factor.Value, 1);
    } else if (model.fraction) {
      gain = option.increase / 100 * row.Factors.reduce((product, factor) => product * factor.Value, 1);
    } else {
      const boost = row.Factors.find(factor => factor.Source === 'boost')?.Value;
      gain = Number.isFinite(boost) && boost > 0 ? current * option.increase / (100 * boost) : NaN;
    }
    if (!Number.isFinite(gain) || gain <= 0) return null;
    return { ...base.player, [model.key]: current + gain };
  }

  function clearCards() {
    host?.querySelectorAll('.nca-upgrade-result, .nca-upgrade-bundle-mark').forEach(node => node.remove());
    host?.querySelectorAll('.nca-upgrade-bundle-card').forEach(card => card.classList.remove('nca-upgrade-bundle-card'));
    if (recommendation) recommendation.hidden = true;
    if (alternatives) {
      alternatives.open = false;
      alternatives.hidden = true;
      alternatives.querySelector('tbody').replaceChildren();
    }
  }

  function setStatus(text) {
    if (status && status.textContent !== text) status.textContent = text;
  }

  function setPreview(...parts) {
    if (!preview) return;
    preview.replaceChildren(...parts.map(part => {
      if (typeof part === 'string') return part;
      const text = document.createElement('strong');
      text.className = 'nca-upgrade-' + part.tone;
      text.textContent = part.text;
      return text;
    }));
  }

  function showBundle(quote, ...parts) {
    setPreview(quote.text, ...(quote.budget ? [' · ', quote.budget] : []), ' · ', ...parts);
  }

  function bundleStats(base, options) {
    let player = base.player;
    for (const option of options) {
      player = upgradedPlayer({ ...base, player }, option);
      if (!player) return null;
    }
    return player;
  }

  function bundleQuote(options, balances) {
    const price = options.reduce((sum, option) => sum + option.price, 0);
    const rounding = options.reduce((sum, option) => sum + option.rounding, 0);
    const currency = options[0].currency;
    const balance = balances?.[currency];
    const names = options.map(option => `${nfmt.format(option.amount)} ${option.name}`).join(' + ');
    let budget;
    if (Number.isFinite(balance) && price - rounding > balance) {
      budget = { tone: 'shortfall',
        text: `${rounding ? '≈' : ''}${compact.format(price - balance)} ${currency} short` };
    } else if (Number.isFinite(balance) && rounding > 0 && price + rounding > balance) {
      budget = 'Check balance against exact game quotes';
    }
    return { text: `${names} · ${rounding ? '≈' : ''}${compact.format(price)} ${currency}`, budget };
  }

  async function compareBundle(base, options, baseline, threshold, signal, usable) {
    if (!options.length) return null;
    if (options.some(option => !option.ready)) {
      setPreview('Waiting for the selected game quotes to settle.');
      return null;
    }
    const quote = bundleQuote(options, base.balances);
    const player = bundleStats(base, options);
    if (!player) {
      showBundle(quote, 'Combined estimate unavailable for these quotes.');
      return null;
    }
    const key = JSON.stringify(['bundle', threshold, options.map(option => option.key)]);
    if (!results.has(key)) {
      showBundle(quote, 'Simulating together…');
      const estimate = await simulate(player, base.rate, threshold, signal);
      if (!usable()) return null;
      results.set(key, estimate);
    }
    const result = results.get(key);
    if (!result) {
      showBundle(quote, `No modeled target met the ${threshold}% minimum win rate.`);
      return null;
    }
    const cutoffChange = baseline ? ` (${signed(result.cutoffId - baseline.cutoffId)} levels)` : '';
    const xpChange = baseline?.xpPerHour > 0
      ? ` (${signed((result.xpPerHour / baseline.xpPerHour - 1) * 100)}%)`
      : '';
    showBundle(quote, 'Estimated cutoff ',
      { tone: 'metric', text: `#${nfmt.format(result.cutoffId)}${cutoffChange}` }, ' · ',
      { tone: 'metric', text: `${compact.format(result.xpPerHour)} projected XP/h${xpChange}` },
      ` at enemy #${nfmt.format(result.id)}`);
    return result;
  }

  function affordableBundles(options, balance) {
    const bundles = [];
    function collect(start, selected, price, highPrice) {
      for (let index = start; index < options.length; index++) {
        const option = options[index];
        const nextHighPrice = highPrice + option.price + option.rounding;
        if (nextHighPrice > balance) continue;
        const next = [...selected, option];
        const nextPrice = price + option.price;
        if (next.length > 1) bundles.push({ options: next, price: nextPrice });
        collect(index + 1, next, nextPrice, nextHighPrice);
      }
    }
    collect(0, [], 0, 0);
    return bundles;
  }

  function showRecommendation(text) {
    if (!recommendation) return;
    recommendation.textContent = text;
    recommendation.hidden = false;
  }

  async function recommendShownBundle(base, options, completed, baseline, threshold, signal, usable, currency = 'space debris') {
    const balance = base.balances?.[currency];
    if (!Number.isFinite(balance) || !baseline?.xpPerHour) return;
    if (options.some(option => !option.ready)) {
      showRecommendation('Bundle comparison is waiting for the game’s upgrade quotes.');
      return;
    }
    const purchasable = options.filter(option => option.affordable && option.price + option.rounding <= balance);
    const key = JSON.stringify(['currency-recommendation', currency, threshold, purchasable.map(option => option.key)]);
    if (!results.has(key)) {
      const candidates = affordableBundles(purchasable, balance);
      const compare = (a, b) => (b.result?.xpPerHour ?? 0) - (a.result?.xpPerHour ?? 0) || a.price - b.price;
      const verified = completed.filter(({option, result}) => purchasable.includes(option) && result)
        .map(({option, result}) => ({options: [option], price: option.price, result}));
      showRecommendation('Checking affordable upgrade bundles…');
      let finalists = candidates;
      if (candidates.length > 4) {
        for (const candidate of candidates) {
          if (!usable()) return;
          const player = bundleStats(base, candidate.options);
          if (player) candidate.result = await simulate(player, base.rate, threshold, signal, true);
        }
        finalists = candidates.sort(compare).slice(0, 4);
      }
      for (const candidate of finalists) {
        if (!usable()) return;
        const player = bundleStats(base, candidate.options);
        if (!player) continue;
        const bundleKey = JSON.stringify(['bundle', threshold, candidate.options.map(option => option.key)]);
        if (!results.has(bundleKey)) {
          const estimate = await simulate(player, base.rate, threshold, signal);
          if (!usable()) return;
          results.set(bundleKey, estimate);
        }
        const result = results.get(bundleKey);
        if (result) verified.push({ ...candidate, result });
      }
      if (!usable()) return;
      const best = verified.sort(compare).find(({result}) => result.xpPerHour >= baseline.xpPerHour * 1.0001);
      results.set(key, best && {
        names: best.options.map(option => option.name),
        change: best.result.xpPerHour / baseline.xpPerHour - 1
      });
    }
    if (!usable()) return;
    const best = results.get(key);
    if (!best) {
      showRecommendation('No affordable set of the shown quotes improved modeled XP/h.');
      return;
    }
    const recommended = options.filter(option => best.names.includes(option.name));
    showRecommendation('Top modeled ' + (currency === 'credits' ? 'credit' : 'debris') + ' bundle · ' +
      bundleQuote(recommended, base.balances).text +
      ` · ${signed(best.change * 100)}% projected XP/h` +
      (best.change < nearTie ? ' · Near tie with baseline' : ''));
    for (const option of recommended) {
      option.card.classList.add('nca-upgrade-bundle-card');
      const mark = document.createElement('p');
      mark.className = 'nca-upgrade-bundle-mark';
      mark.textContent = 'In top modeled bundle';
      option.card.append(mark);
    }
  }

  function showCloseAllocations(verified, match, baseline, balance, purchases, approximate = false) {
    if (!alternatives) return;
    const close = verified.filter(plan => plan !== match &&
      (match.result.xpPerHour - plan.result.xpPerHour) / baseline.xpPerHour < nearTie);
    if (!close.length) return;
    const body = alternatives.querySelector('tbody');
    body.replaceChildren();
    for (const plan of [match, ...close]) {
      const row = body.insertRow();
      const label = document.createElement('th');
      label.scope = 'row';
      const names = purchases(plan.quantities).map(option => `${nfmt.format(option.amount)} ${option.name}`);
      label.textContent = (plan === match ? 'Top · ' : '') + names.join(' + ');
      row.append(label);
      row.insertCell().textContent = `${approximate ? '≈' : ''}${nfmt.format(plan.cost)} · ${nfmt.format(balance - plan.cost)} left`;
      row.insertCell().textContent = '#' + nfmt.format(plan.result.cutoffId);
      row.insertCell().textContent = nfmt.format(Math.round(plan.result.xpPerHour));
      const gap = (plan.result.xpPerHour / match.result.xpPerHour - 1) * 100;
      row.insertCell().textContent = plan === match ? '—' : gap === 0 ? 'Tied' :
        Math.abs(gap) < .01 ? '<0.01% lower' : signed(gap) + '%';
    }
    alternatives.hidden = false;
  }

  async function optimizeAllocation(base, options, baseline, threshold, signal, usable, currency = 'space debris') {
    const ship = currency === 'credits';
    const balance = Math.floor(base.balances?.[currency]);
    const pricing = ship ? base.creditPricing : base.debrisPricing;
    if (!Number.isSafeInteger(balance) || balance < 0 || !pricing?.levels ||
        (!ship && (!Number.isSafeInteger(pricing.plant) || pricing.plant < 0)) ||
        !Object.values(pricing.levels).every(level => Number.isSafeInteger(level) && level >= 0) ||
        options.length !== Object.keys(pricing.levels).length ||
        !options.every(option => option.ready && Object.hasOwn(pricing.levels, option.name))) {
      showRecommendation('Cannot verify the upgrade quotes and balance. Let the game quotes settle, then try again.');
      return;
    }
    const cards = options.map(option => {
      const level = pricing.levels[option.name];
      const effect = models[option.name].fraction ? .1 : .05;
      const gain = ship ? amount => shipCreditGain(option.name, level, amount) : amount => effect * amount;
      const totals = ship ? shipCreditPriceTable(level, balance, option.amount) :
        debrisPriceTable(level, pricing.plant, balance, option.amount);
      const quotedPrice = ship ? shipCreditQuote(level, option.amount) : totals[option.amount];
      return { option, gain, totals, quotedPrice };
    });
    if (cards.some(({option, gain, quotedPrice}) =>
      !Number.isFinite(quotedPrice) || Math.abs(quotedPrice - option.price) > option.rounding + (ship ? .50000001 : 1e-8) ||
      Math.abs(gain(option.amount) - option.increase) > option.gainRounding + 1e-8)) {
      showRecommendation('The game’s displayed quote disagrees with the modeled price or stat gain. Check the quotes and try again.');
      return;
    }
    if (!baseline?.xpPerHour) {
      showRecommendation('No baseline enemy met the minimum win rate. Check your Battle setup and try again.');
      return;
    }
    const purchases = quantities => cards.flatMap(({option, totals, gain}, index) => {
      const amount = quantities[index];
      return amount ? [{...option, amount, price: totals[amount], increase: gain(amount)}] : [];
    });
    showRecommendation('Searching for affordable quantities across the upgrade cards…');
    const verified = await findUpgradeAllocation({
      cards, balance, signal, stages: ship ? 8 : 4,
      estimate(quantities, screening) {
        const player = bundleStats(base, purchases(quantities));
        return player && simulate(player, base.rate, threshold, signal, screening);
      }
    });
    if (!usable()) return;
    const match = verified.find(plan => plan.result.xpPerHour >= baseline.xpPerHour * 1.0001);
    if (!match) {
      showRecommendation('No allocation found that improves projected XP/h within your balance.');
      return;
    }
    const xpChange = match.result.xpPerHour / baseline.xpPerHour - 1;
    const levelsChange = match.result.cutoffId - baseline.cutoffId;
    showRecommendation('Best modeled allocation found · ' +
      `${ship ? '≈' : ''}${nfmt.format(match.cost)} ${currency} · ${nfmt.format(balance - match.cost)} left · ` +
      `Enemy cutoff #${nfmt.format(match.result.cutoffId)} (${signed(levelsChange)} levels) · ` +
      `${compact.format(match.result.xpPerHour)} projected XP/h (${signed(xpChange * 100)}%)` +
      (xpChange < nearTie ? ' · Near tie with baseline' : ''));
    showCloseAllocations(verified, match, baseline, balance, purchases, ship);
    for (const option of purchases(match.quantities)) {
      option.card.classList.add('nca-upgrade-bundle-card');
      const mark = document.createElement('p');
      mark.className = 'nca-upgrade-bundle-mark';
      mark.textContent = `Buy ${nfmt.format(option.amount)} ${option.amount === 1 ? 'level' : 'levels'} · ${ship ? '≈' : ''}${nfmt.format(option.price)} ${currency}`;
      option.card.append(mark);
    }
  }

  function invalidate() {
    optimizerActive = false;
    snapshot = undefined;
    snapshotRead = undefined;
    results.clear();
    clearTimeout(expires);
    clearCards();
  }

  function refreshSnapshot() {
    if (snapshot && Date.now() - snapshot.at < maxAge) return Promise.resolve(snapshot);
    if (snapshotRead) return snapshotRead;
    const task = readSnapshot().then(value => {
      if (snapshotRead === task) snapshot = value;
      return value;
    }).finally(() => {
      if (snapshotRead === task) snapshotRead = undefined;
    });
    snapshotRead = task;
    return task;
  }

  function showResult(option, text, recommended = false) {
    let note = option.card.querySelector('.nca-upgrade-result');
    if (!note) {
      note = document.createElement('p');
      note.className = 'nca-upgrade-result';
      option.card.append(note);
    }
    note.classList.toggle('nca-upgrade-best', recommended);
    if (note.textContent !== text) note.textContent = text;
  }

  const statLabels = {
    avgDamage: 'damage', armor: 'armor', maxHp: 'hull', accuracy: 'accuracy', evasion: 'evasion',
    critFrac: 'critical hit chance', critDmgMult: 'critical hit damage', multiFrac: 'multi-hit chance'
  };

  function describeStatGain(player, upgraded, option) {
    const key = models[option.name].key;
    const before = player[key];
    const after = upgraded[key];
    const percent = before > 0 ? (after - before) / before * 100 : null;
    const label = statLabels[key];
    if (percent === null && models[option.name].fraction) {
      return { text: `+${nfmt.format((after - before) * 100)} percentage points ${label}`, percent };
    }
    const formatted = percent < .01 ? '<0.01%' : `+${nfmt.format(percent)}%`;
    return { text: `${formatted} effective ${label}`, percent };
  }

  const signed = value => (value > 0 ? '+' : '') + nfmt.format(value);
  function describe(base, result, statPercent = 0) {
    if (!result || !base) return 'No simulated target met the minimum win rate for this comparison.';
    const xp = base.xpPerHour ? result.xpPerHour / base.xpPerHour - 1 : 0;
    const cutoffChange = result.cutoffId - base.cutoffId;
    const cutoff = cutoffChange >= 0
      ? `${signed(cutoffChange)} estimated enemy levels at cutoff`
      : 'Cutoff gain unresolved';
    if (Math.abs(xp) < nearTie) {
      if (statPercent < 1) return 'No clear farming change · Within 1% of baseline XP/h';
      return cutoff + (xp >= .00005
        ? ` · ${signed(xp * 100)}% projected XP/h · Near tie with baseline`
        : ' · Farming gain unresolved within 1% of baseline XP/h');
    }
    return `${cutoff} · ${signed(xp * 100)}% projected XP/h`;
  }

  async function compare(options, selected, activeJob, optimize = false) {
    if (job !== activeJob) return;
    if (!options.some(option => option.ready)) {
      setStatus('Waiting for the game to show a settled upgrade quote.');
      return;
    }
    if (!snapshot || Date.now() - snapshot.at >= maxAge) setStatus('Reading a fresh combat snapshot…');
    let base;
    try {
      base = await refreshSnapshot();
    } catch {
      if (job !== activeJob) return;
      retryAfter = Date.now() + 15_000;
      clearCards();
      setStatus('No recent combat snapshot. Make sure you are signed in, then select the comparison button. If it still fails, open Battle to check that your combat stats load, then return here.');
      if (selected.length) setPreview('Combined estimate unavailable until a fresh snapshot loads.');
      return;
    }
    if (job !== activeJob || base !== snapshot || Date.now() - base.at >= maxAge) return;
    clearTimeout(expires);
    expires = setTimeout(() => {
      workKey = '';
      invalidate();
      reconcile();
    }, Math.max(0, base.at + maxAge - Date.now()));
    const stamp = new Date(base.at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit', second: '2-digit'});
    setStatus(`Snapshot ${stamp} · comparing live quotes…`);
    const threshold = getThreshold();
    const baselineKey = `baseline:${threshold}`;
    const usable = () => job === activeJob && base === snapshot && Date.now() - base.at < maxAge;
    const completed = [];
    try {
      if (!results.has(baselineKey)) {
        const estimate = await simulate(base.player, base.rate, threshold, activeJob.signal);
        if (!usable()) return;
        results.set(baselineKey, estimate);
      }
      const baseline = results.get(baselineKey);
      const currency = location.pathname === '/boosts/ship' ? 'credits' : 'space debris';
      if (optimize) {
        await optimizeAllocation(base, options, baseline, threshold, activeJob.signal, usable, currency);
        if (usable()) setStatus(`Snapshot ${stamp} · ${threshold}% minimum win rate` +
          (baseline?.cutoffId > 3000 ? ' · Enemy stats above #3,000 are extrapolated.' : ''));
        return;
      }
      const bundle = await compareBundle(base, selected, baseline, threshold, activeJob.signal, usable);
      for (const option of options) {
        if (!usable()) return;
        if (!option.ready) continue;
        const modelled = upgradedPlayer(base, option);
        if (!modelled) {
          showResult(option, 'Estimate unavailable for this quote.');
          continue;
        }
        const cacheKey = JSON.stringify([threshold, option.key]);
        if (!results.has(cacheKey)) {
          const estimate = await simulate(modelled, base.rate, threshold, activeJob.signal);
          if (!usable()) return;
          results.set(cacheKey, estimate);
        }
        const result = results.get(cacheKey);
        const gain = describeStatGain(base.player, modelled, option);
        const text = gain.text + ' · ' + describe(baseline, result, gain.percent ?? 0);
        completed.push({ option, result, text });
        showResult(option, text);
      }
      if (!usable()) return;
      const extrapolated = baseline?.cutoffId > 3000 || bundle?.cutoffId > 3000 ||
        completed.some(({ result }) => result?.cutoffId > 3000);
      setStatus(`Snapshot ${stamp} · ${threshold}% minimum win rate` +
        (extrapolated ? ' · Enemy stats above #3,000 are extrapolated.' : ''));
      await recommendShownBundle(base, options, completed, baseline, threshold, activeJob.signal, usable, currency);
    } catch (error) {
      if (usable() && error.name !== 'AbortError') {
        clearCards();
        setStatus('Could not compare these quotes. Select the comparison button to try again.');
        if (selected.length) setPreview('Combined estimate unavailable. Select the comparison button to retry.');
      }
    }
  }

  function resetPage() {
    optimizerActive = false;
    layout?.disconnect();
    layout = undefined;
    clearTimeout(timer);
    job?.abort();
    job = undefined;
    clearCards();
    if (host) {
      host.querySelectorAll('.nca-upgrade-choice').forEach(node => node.remove());
      host.removeEventListener('input', onInput);
      host.removeEventListener('click', onClick, true);
    }
    bar?.remove();
    bar = status = preview = recommendation = alternatives = host = undefined;
    levels = new Map();
    workKey = '';
  }

  function onInput(event) {
    if (event.target.matches('.boost-amount-input')) reconcile();
  }

  function onClick(event) {
    const buy = event.target.closest('button');
    if (!buy?.closest('.p-card') || !/^Buy\s/i.test(buy.innerText.trim())) return;
    invalidate();
    retryAfter = Date.now() + 1000;
    workKey = '';
    reconcile();
  }

  function alignPreview() {
    if (!bar || !host) return;
    const cards = [...host.querySelectorAll('.p-card')].filter(card => card.querySelector('.boost-title'));
    const rects = cards.map(card => card.getBoundingClientRect()).filter(rect => rect.width > 0);
    if (!rects.length) return;
    const grid = host.getBoundingClientRect();
    const left = Math.min(...rects.map(rect => rect.left));
    const right = Math.max(...rects.map(rect => rect.right));
    const style = getComputedStyle(host);
    bar.style.setProperty('--nca-preview-width', `${right - left}px`);
    bar.style.setProperty('--nca-preview-offset', `${Math.max(0, style.direction === 'rtl' ? grid.right - right : left - grid.left)}px`);
    const title = cards[0].querySelector('.boost-title');
    const body = [...cards[0].querySelectorAll('button')].find(button => /^Buy\s/i.test(button.innerText.trim()));
    if (title) {
      const heading = getComputedStyle(title);
      bar.style.setProperty('--nca-title-size', heading.fontSize);
      bar.style.setProperty('--nca-title-line-height', heading.lineHeight);
    }
    if (body) {
      const text = getComputedStyle(body);
      bar.style.setProperty('--nca-text-size', text.fontSize);
      bar.style.setProperty('--nca-text-line-height', text.lineHeight);
      bar.style.setProperty('--nca-font-family', text.fontFamily);
    }
  }

  function ensureChoice(option, included) {
    if (option.card.querySelector('.nca-upgrade-choice')) return;
    const label = document.createElement('label');
    label.className = 'nca-upgrade-choice';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = included.has(option.name);
    input.setAttribute('aria-label', `Include in preview — ${option.name}`);
    input.addEventListener('change', () => {
      if (input.checked) included.add(option.name);
      else included.delete(option.name);
      reconcile();
    });
    label.append(input, 'Include in preview');
    option.card.append(label);
  }

  function renderPreviewQuotes(selected, pending) {
    if (!selected.length) setPreview('Select upgrades below to compare their combined effect.');
    else if (selected.every(option => option.ready)) {
      showBundle(bundleQuote(selected, snapshot?.balances), pending ? 'Estimate pending comparison' : 'Preparing estimate…');
    } else {
      setPreview('Waiting for the selected game quotes to settle.');
    }
  }

  function reconcile(start = false) {
    if (snapshot && Date.now() - snapshot.at >= maxAge) {
      invalidate();
      workKey = '';
    }
    const route = location.pathname;
    const ship = route === '/boosts/ship';
    if (!routes.has(route)) {
      if (lastRoute && routes.has(lastRoute) && route !== '/battle') invalidate();
      lastRoute = route;
      if (host) resetPage();
      return;
    }
    if (lastRoute && !routes.has(lastRoute) && lastRoute !== '/battle') invalidate();
    if (host && lastRoute !== route) resetPage();
    lastRoute = route;
    const cards = [...document.querySelectorAll('main .p-card')];
    const options = cards.map(quote).filter(Boolean);
    const parent = options[0]?.card.closest('.card-grid');
    if (!parent || options.some(option => !parent.contains(option.card))) {
      if (host) resetPage();
      return;
    }
    if (host !== parent || !bar?.isConnected) {
      resetPage();
      host = parent;
      bar = document.createElement('section');
      bar.className = 'nca-upgrade-bar';
      bar.innerHTML = '<strong>Upgrade Preview</strong><button type="button">Refresh snapshot</button>' +
        '<p class="nca-upgrade-preview" aria-live="polite"></p>' +
        '<p class="nca-upgrade-recommendation" aria-live="polite" hidden></p>' +
        '<details class="nca-close-allocations" hidden><summary>Other tested allocations are close</summary>' +
        '<div class="nca-close-table" role="region" aria-label="Close allocation comparison" tabindex="0">' +
        '<table><thead><tr><th scope="col">Allocation</th><th scope="col">Cost</th>' +
        '<th scope="col">Enemy cutoff</th><th scope="col">Projected XP/h</th><th scope="col">XP/h vs. top</th>' +
        '</tr></thead><tbody></tbody></table></div></details>' +
        '<p class="nca-upgrade-status" role="status"></p>';
      const button = bar.querySelector('button');
      button.textContent = ship ? 'Compare ship upgrades' : 'Compare debris upgrades';
      const optimize = document.createElement('button');
      optimize.type = 'button';
      optimize.textContent = 'Find best quantities';
      optimize.addEventListener('click', () => {
        invalidate();
        retryAfter = 0;
        reconcile('optimize');
      });
      button.after(optimize);
      preview = bar.querySelector('.nca-upgrade-preview');
      recommendation = bar.querySelector('.nca-upgrade-recommendation');
      alternatives = bar.querySelector('.nca-close-allocations');
      status = bar.querySelector('.nca-upgrade-status');
      button.addEventListener('click', () => {
        retryAfter = 0;
        reconcile(true);
      });
      parent.before(bar);
      layout = new ResizeObserver(alignPreview);
      layout.observe(host);
      for (const option of options) layout.observe(option.card);
      alignPreview();
      host.addEventListener('input', onInput);
      host.addEventListener('click', onClick, true);
    }
    if (options.some(option => levels.has(option.name) && option.level && levels.get(option.name) !== option.level)) {
      invalidate();
      retryAfter = 0;
      workKey = '';
    }
    levels = new Map(options.filter(option => option.level).map(option => [option.name, option.level]));
    if (!selections.has(route)) selections.set(route, new Set());
    const included = selections.get(route);
    for (const option of options) ensureChoice(option, included);
    const selected = options.filter(option => included.has(option.name));
    const key = JSON.stringify([route, getThreshold(), options.map(option => option.key ?? option.name),
      selected.map(option => option.name)]);
    if (key === workKey && !start) return;
    workKey = key;
    if (optimizerActive && !start) {
      renderPreviewQuotes(selected, true);
      return;
    }
    optimizerActive = start === 'optimize';
    clearTimeout(timer);
    job?.abort();
    job = undefined;
    clearCards();
    const waitingForClick = !start;
    setStatus(waitingForClick ? 'Set quantities and compare them, or select Find best quantities.' :
      'Preparing upgrade estimates…');
    renderPreviewQuotes(selected, waitingForClick);
    if (waitingForClick) return;
    if (start === 'optimize') setPreview(`The optimizer uses your full ${ship ? 'credit' : 'debris'} balance. Selected preview quotes are unchanged.`);
    job = new AbortController();
    const activeJob = job;
    timer = setTimeout(() => void compare(options, selected, activeJob, start === 'optimize'), Math.max(quotesSettle, retryAfter - Date.now()));
  }

  return {
    reconcile,
    clear() {
      resetPage();
      invalidate();
      selections.clear();
      lastRoute = undefined;
      retryAfter = 0;
    }
  };
}
