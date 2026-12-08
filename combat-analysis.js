// Adapted from Now We Wait Combat Advisor v1.0.4 with author permission.
// https://greasyfork.org/en/scripts/609554-now-we-wait-combat-advisor/code
/* Import approach adapted from Elewar's MIT-licensed Combat Sim Exporter.
 * Combat model adapted from the supplied NWW simulator (worker.js / app.js).
 * Enemy curve updated from the supplied v4 simulator; interpolation/extrapolation
 * and damage distribution are model assumptions, not server guarantees.
 */
(() => {
  'use strict';
  const ID = 'nww-combat-advisor';
  const MAX_ID = 1000000;
  const MAX_ROUNDS = 1500;
  const VERIFY_RUNS = 10000;
  const PROBE_RUNS = 1200;
  const PUSH_WIN_RATE = 20;
  const shells = Object.freeze({
    standard: { name: 'Standard shells', damage: 0, accuracy: 1, piercing: false },
    he_shell: { name: 'High Explosive Shell', damage: .25, accuracy: 1, piercing: false },
    guided_shell: { name: 'Guided Shell', damage: .30, accuracy: 1.20, piercing: false },
    titanium_ap_shell: { name: 'Titanium Armor Piercing Shell', damage: .40, accuracy: 1, piercing: true },
    du_penetrator_shell: { name: 'Depleted Uranium Piercing Shell', damage: .60, accuracy: 1, piercing: true },
    fissile_shell: { name: 'Fissile Shell', damage: 1, accuracy: 1, piercing: false }
  });
  const fmt = n => Number(n).toLocaleString('en-US');
  const pct = n => `${n.toFixed(2)}%`;
  const sleep = () => new Promise(resolve => setTimeout(resolve, 0));
  let busy = false, panel;
  let combatSession;
  let minimumWinRate = 99.5;
  let pushMode = false;
  let upgradeAdvice;

  function number(value, label, min = 0) {
    if (value == null || value === '' || !Number.isFinite(Number(value)) || Number(value) < min) {
      throw new Error(`Missing or invalid ${label}.`);
    }
    return Number(value);
  }

  function playerStats(me) {
    const mods = me.EquippedModules;
    if (!Array.isArray(mods)) throw new Error('Equipped modules unavailable.');
    const repairPct = Math.max(0, ...mods.filter(m => m.Type === 'repair-drones' && m.Equipped !== false)
      .map(m => number(m.RepairPercentage, 'repair percentage')));
    const cannon = mods.find(m => m.Type === 'cannon' && m.Equipped !== false);
    const loaded = cannon?.LoadedRound;
    const shell = loaded && Number(loaded.Rounds) > 0 ? loaded.Round : 'standard';
    if (!Object.hasOwn(shells, shell)) throw new Error(`Unknown ammunition: ${shell}.`);
    return {
      enemyId: number(me.CurrentMonsterID, 'current enemy', 1),
      maxHp: number(me.ModifiedHealth, 'health', 1),
      avgDamage: number(me.ModifiedAverageDamage, 'damage', 1),
      accuracy: number(me.ModifiedAccuracy, 'accuracy', 1),
      evasion: number(me.ModifiedEvasion, 'evasion', 1),
      armor: number(me.ModifiedArmor, 'armor'),
      critFrac: number(me.ModifiedCriticalHitChance, 'crit chance') / 1000,
      critDmgMult: number(me.ModifiedCriticalHitDamageMultiplier, 'crit multiplier', 1),
      multiFrac: number(me.ModifiedMultiHitChance, 'multi-hit') / 1000,
      repairFrac: Math.min(.95, repairPct / 100),
      shell,
      cannonBonus: cannon?.DamageIncreasePercentage,
      ammo: shell === 'standard' ? null : Number(loaded.Rounds)
    };
  }

  function ammoStats(player, combat, shell) {
    if (shell === player.shell) return player;
    const selected = shells[shell];
    const equipped = shells[player.shell];
    const stats = combat?.Stats;
    const damage = stats?.find(row => row.Stat === 'damage');
    const accuracy = stats?.find(row => row.Stat === 'accuracy');
    const cannon = number(player.cannonBonus, 'equipped cannon damage bonus') / 100;
    const gear = number(damage?.Factors?.find(factor => factor.Source === 'gear-percentage')?.Value,
      'combat gear damage multiplier', Number.EPSILON);
    const currentAccuracyFactor = accuracy?.Factors?.find(factor => factor.Source === 'rounds')?.Value ?? 1;
    const matches = (total, value) => Number.isFinite(total) &&
      Math.abs(total - value) <= Math.max(.01, Math.abs(value) * 1e-8);
    if (!matches(damage?.Total, player.avgDamage) || !matches(accuracy?.Total, player.accuracy)) {
      throw new Error('Combat stats changed during the read. Analyze again.');
    }
    if (currentAccuracyFactor !== equipped.accuracy ||
        damage.Factors.some(factor => factor.Source === 'rounds' && factor.Value !== 1)) {
      throw new Error('The equipped ammo modifiers do not match the simulator. Try Currently equipped.');
    }
    // Extra shell damage scales the cannon's bonus inside the gear multiplier.
    const gearWithSelectedShell = gear + cannon * (selected.damage - equipped.damage);
    if (gearWithSelectedShell < 1) throw new Error('Could not separate the current shell damage bonus.');
    return {
      ...player,
      shell,
      ammo: null,
      avgDamage: damage.Total * gearWithSelectedShell / gear,
      accuracy: accuracy.Total * selected.accuracy / currentAccuracyFactor
    };
  }

  function compareCutoffs(baseline, selected) {
    if (!baseline || !selected) return 'Could not compare cutoffs at this minimum win rate.';
    const delta = selected.id - baseline.id;
    const signed = delta > 0 ? '+' + fmt(delta) : fmt(delta);
    const xp = baseline.xpPerHour > 0
      ? (selected.xpPerHour / baseline.xpPerHour - 1) * 100
      : null;
    const xpNote = xp === null ? '' : ` · ${xp >= 0 ? '+' : ''}${xp.toFixed(2)}% projected XP/h at the cutoffs`;
    return `Estimated cutoff #${fmt(baseline.id)} → #${fmt(selected.id)} (${signed} enemy levels)${xpNote}`;
  }

  // Enemy stat reference samples supplied with the updated simulator.
  // Columns: enemy ID, health, evasion, accuracy.
  const ENEMY_ANCHORS = [
    [10, 3100, 700, 950],
    [100, 106425, 5228, 7770],
    [500, 21027201, 31488, 53274],
    [750, 85872855, 63418, 120144],
    [1000, 234611132, 120481, 249258],
    [1250, 513029770, 216369, 474520],
    [1550, 1095000000, 403081, 921092],
    [1750, 1675096683, 589104, 1373175],
    [2320, 4526358258, 1469365, 3525251],
    [2800, 8792471417, 2765129, 6710643],
    [2810, 8903906025, 2798814, 6793570],
    [2950, 10572691655, 3302580, 8034252],
    [3000, 11219647195, 3497573, 8514692]
  ];
  const HP_TO_DAMAGE = 33.544;

  function effectiveEnemyId(id) {
    const n = Math.max(1, id);
    return n > 10000 ? 10000 + (n - 10000) / 10 : n;
  }

  function enemyCore(eff) {
    const base = [x => 600 + 250*x, x => 200 + 50*x, x => 200 + 75*x];
    if (eff <= 10) return base.map(fn => Math.round(fn(eff)));
    if (eff > 3000) {
      const r = (eff / 3000) ** 3, d = eff - 3000;
      return [11219647195 * r * Math.exp(.000208*d),
        base[1](eff) + (3497573 - base[1](3000)) * r * Math.exp(.000188*d),
        base[2](eff) + (8514692 - base[2](3000)) * r * Math.exp(.000188*d)];
    }
    const i = ENEMY_ANCHORS.findIndex(a => a[0] >= eff);
    const upper = ENEMY_ANCHORS[i];
    if (upper[0] === eff) return upper.slice(1);
    const lower = ENEMY_ANCHORS[i-1];
    const t = Math.log(eff/lower[0]) / Math.log(upper[0]/lower[0]);
    return base.map((fn, k) => {
      const low = Math.max(.5, lower[k+1] - fn(lower[0]));
      const high = Math.max(.5, upper[k+1] - fn(upper[0]));
      return fn(eff) + low * (high/low)**t;
    });
  }

  function seededRandom(seed) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function buildEnemy(id) {
    const eff = effectiveEnemyId(id);
    const [hp, eva, acc] = enemyCore(eff);
    return {
      id, hp, eva, acc,
      rawDmg: hp / HP_TO_DAMAGE,
      armorK: 1500 + .1 * eff * eff
    };
  }

  function prepareFight(p, e) {
    return {
      hp: p.maxHp, enemyHp: e.hp,
      pHit: p.accuracy / (p.accuracy + e.eva),
      eHit: e.acc / (e.acc + p.evasion),
      pBase: p.avgDamage,
      eBase: e.rawDmg * e.armorK / (p.armor + e.armorK) * (1 - p.repairFrac),
      volleys: 1 + Math.floor(p.multiFrac), extraVolley: p.multiFrac % 1,
      crits: Math.floor(p.critFrac), extraCrit: p.critFrac % 1,
      critMult: p.critDmgMult
    };
  }

  function fight(f, rng) {
    let hp = f.hp, enemyHp = f.enemyHp, rounds = 0;
    while (rounds < MAX_ROUNDS && hp > 0 && enemyHp > 0) {
      rounds++;
      const volleys = f.volleys + (rng() < f.extraVolley ? 1 : 0);
      for (let v = 0; v < volleys; v++) {
        if (rng() < f.pHit) {
          const crits = f.crits + (rng() < f.extraCrit ? 1 : 0);
          enemyHp -= f.pBase * (crits ? crits * f.critMult : 1) * (.92 + rng() * .16);
          if (enemyHp <= 0) break;
        }
      }
      if (enemyHp <= 0) break;
      if (rng() < f.eHit) hp -= f.eBase * (.92 + rng() * .16);
    }
    return { win: enemyHp <= 0 && hp > 0, rounds };
  }

  // Short time slices keep the page responsive without requiring an external worker file.
  async function batch(p, id, runs, seed, signal) {
    const f = prepareFight(p, buildEnemy(id));
    const rng = seededRandom(seed);
    let wins = 0, rounds = 0, start = performance.now();
    for (let i = 0; i < runs; i++) {
      if ((i & 31) === 0) signal?.throwIfAborted();
      const r = fight(f, rng);
      wins += Number(r.win);
      rounds += r.rounds;
      if ((i & 31) === 31 && performance.now() - start > 12) {
        await sleep(); start = performance.now();
      }
    }
    return { id, wins, runs, rate: 100 * wins / runs, rounds: rounds / runs };
  }

  async function scan(p, target, progress, signal, screening = false) {
    // First find a bracket around the current enemy, then binary search.
    const cache = new Map();
    async function probe(id) {
      if (!cache.has(id)) {
        progress(`Scanning enemy #${fmt(id)}…`);
        cache.set(id, await batch(p, id, screening ? 256 : PROBE_RUNS, 987654321, signal));
      }
      return cache.get(id);
    }
    const pass = r => r.rate >= target;
    const current = Math.min(MAX_ID, Math.max(1, Math.floor(p.enemyId)));
    let lo = 0, hi = MAX_ID + 1;
    if (pass(await probe(current))) {
      lo = current;
      for (let step = 16; lo < MAX_ID; step *= 2) {
        const candidate = Math.min(MAX_ID, lo + step);
        if (pass(await probe(candidate))) lo = candidate;
        else { hi = candidate; break; }
      }
    } else {
      hi = current;
      for (let step = 16; hi > 1; step *= 2) {
        const candidate = Math.max(1, hi - step);
        if (pass(await probe(candidate))) { lo = candidate; break; }
        hi = candidate;
      }
    }
    while (hi - lo > 1) {
      const mid = Math.floor((hi + lo) / 2);
      if (pass(await probe(mid))) lo = mid;
      else hi = mid;
    }
    if (screening) return lo ? [await probe(lo)] : [];
    const verified = new Map();
    async function verify(id) {
      if (!verified.has(id)) {
        progress(`Verifying enemy #${fmt(id)} (${fmt(VERIFY_RUNS)} fights)…`);
        verified.set(id, await batch(p, id, VERIFY_RUNS, 123456789, signal));
      }
      return verified.get(id);
    }
    // Refine using larger, independently seeded batches. Never return a failed result.
    let vLo = 0, vHi = MAX_ID + 1;
    const candidate = Math.max(1, lo);
    if (pass(await verify(candidate))) {
      vLo = candidate;
      for (let step = 2; vLo < MAX_ID; step *= 2) {
        const id = Math.min(MAX_ID, vLo + step);
        if (pass(await verify(id))) vLo = id;
        else { vHi = id; break; }
      }
    } else {
      vHi = candidate;
      for (let step = 2; vHi > 1; step *= 2) {
        const id = Math.max(1, vHi - step);
        if (pass(await verify(id))) { vLo = id; break; }
        vHi = id;
      }
    }
    while (vHi - vLo > 1) {
      const id = Math.floor((vHi + vLo) / 2);
      if (pass(await verify(id))) vLo = id;
      else vHi = id;
    }
    const nearby = vLo ? [vLo - 10, vLo, vLo + 10] : [1];
    const ids = [...new Set([current, ...nearby.filter(id => id > 0 && id <= MAX_ID)])];
    const candidates = [];
    for (const id of ids) candidates.push(await verify(id));
    return candidates;
  }

  // Keep game credentials inside this content script and restrict requests to these reads.
  async function gameGet(resource) {
    const signal = combatSession?.signal;
    if (!signal) throw new Error('Combat Analysis is disabled.');
    const endpoints = { player: '/api/players/me', rates: '/api/players/rates', combat: '/api/players/combat' };
    if (!Object.hasOwn(endpoints, resource)) throw new Error('Unsupported combat data request.');
    const token = localStorage.getItem('auth.token');
    if (!token) throw new Error('Log in to read combat data.');
    const response = await fetch('https://backend.now-we-wait.nl' + endpoints[resource], {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'X-Device-ID': localStorage.getItem('nww-device-id') || '' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : signal
    });
    if (!response.ok) throw new Error(`Combat data unavailable (HTTP ${response.status}).`);
    const data = await response.json();
    signal.throwIfAborted();
    if (localStorage.getItem('auth.token') !== token) throw new Error('Game session changed. Try again.');
    return data;
  }

  // Anomaly estimates use the actual reward multipliers returned by /players/rates.
  // Strip the currently active anomaly factor before valuing a hovered anomaly.
  // Compare with fighting normally; these are gross rewards, not market prices.
  const ANOMALY_TTL = 60000;
  let rewardCache = null, rewardPending = null, rewardError = '', rewardAttempt = 0;

  function rewardMultiplier(rates, stat, includeAnomaly = false) {
    const row = rates?.Stats?.find(r => String(r.Stat).toLowerCase() === stat);
    if (!row || !Array.isArray(row.Factors)) throw new Error(`Missing ${stat} rate data.`);
    const total = number(row.Total, `${stat} multiplier`);
    if (includeAnomaly) return total;
    const anomaly = row.Factors.find(f => String(f.Source).toLowerCase() === 'anomaly');
    if (!anomaly) return total;
    const factor = number(anomaly.Value, `${stat} anomaly factor`);
    if (factor <= 0) throw new Error(`Cannot remove the active ${stat} anomaly factor.`);
    return total / factor;
  }

  function baseRewards(id) {
    const e = effectiveEnemyId(id);
    return {
      credits: Math.round(150 + 2*e + .000008*e*e),
      experience: Math.round(250 + 5*e + .000008*e*e)
    };
  }

  function rewardSnapshot(me, rates) {
    const enemyId = number(me?.CurrentMonsterID, 'current enemy', 1);
    const base = baseRewards(enemyId);
    const credits = rewardMultiplier(rates, 'credits');
    const experience = rewardMultiplier(rates, 'experience');
    return { enemyId, credits, experience,
      creditsPerWin: base.credits * credits,
      xpPerWin: base.experience * experience,
      time: Date.now() };
  }

  async function fetchRewardData() {
    rewardAttempt = Date.now();
    rewardError = '';
    try {
      const session = combatSession;
      const [me, rates] = await Promise.all([gameGet('player'), gameGet('rates')]);
      if (session !== combatSession) return;
      rewardCache = rewardSnapshot(me, rates);
    } catch (error) {
      rewardCache = null;
      rewardError = error.message;
    } finally {
      rewardPending = null;
      if (combatSession) updateAnomalyPopovers();
    }
  }

  function parseAnomalyRows(wrapper) {
    // Read only native rows; never read the summary that this script adds.
    const result = { ticks: null, credits: 0, experience: 0, hasDownside: false };
    for (const row of wrapper.querySelectorAll(':scope > .row')) {
      const txt = row.textContent.trim();
      const ticks = txt.match(/^Remaining ticks:\s*([\d,]+)\s*$/i);
      if (ticks) result.ticks = Number(ticks[1].replace(/,/g, ''));
      const boost = txt.match(/^(Credits|Experience) boost:\s*([+−-]?[\d]+(?:[.,]\d+)?)\s*%/i);
      if (boost) result[boost[1].toLowerCase()] = Number(boost[2].replace('−', '-').replace(',', '.'));
      if (row.querySelector('.colored-stat.negative')) result.hasDownside = true;
    }
    return result;
  }

  function anomalyValue(reward, anomaly) {
    const calculate = (multiplier, perWin, boost) => ({
      before: multiplier, after: multiplier * (1 + boost/100),
      extraPerWin: perWin * boost/100,
      extraTotal: anomaly.ticks === null ? null : perWin * boost/100 * anomaly.ticks
    });
    return {
      credits: calculate(reward.credits, reward.creditsPerWin, anomaly.credits),
      experience: calculate(reward.experience, reward.xpPerWin, anomaly.experience)
    };
  }

  function shortSigned(value) {
    const abs = Math.abs(value);
    const sign = value > 0 ? '+' : value < 0 ? '−' : '';
    for (const [unit, suffix] of [[1e15,'Qa'],[1e12,'T'],[1e9,'B'],[1e6,'M'],[1e3,'k']]) {
      if (abs >= unit) return sign + (abs/unit).toLocaleString('en-US', {maximumFractionDigits:2}) + suffix;
    }
    return sign + abs.toLocaleString('en-US', {maximumFractionDigits:2});
  }

  function updateAnomalyPopovers() {
    const wrappers = document.querySelectorAll('.p-popover-content .anomaly-wrapper');
    for (const wrapper of wrappers) {
      const name = wrapper.querySelector('.player-anomaly');
      const nameRow = name?.closest('.row');
      if (!nameRow || nameRow.parentElement !== wrapper) continue;
      let box = wrapper.querySelector(':scope > .nca-anomaly-value');
      if (!box) {
        box = document.createElement('div');
        box.className = 'nca-anomaly-value';
        nameRow.insertAdjacentElement('afterend', box);
      }
      const a = parseAnomalyRows(wrapper);
      const stale = !rewardCache || Date.now() - rewardCache.time >= ANOMALY_TTL;
      if (stale && !rewardPending && Date.now() - rewardAttempt >= ANOMALY_TTL) {
        rewardCache = null;
        rewardPending = fetchRewardData();
      }
      const key = JSON.stringify([a, rewardCache?.time, Boolean(rewardPending), rewardError]);
      if (box.dataset.renderKey === key) continue;
      box.dataset.renderKey = key;
      box.replaceChildren();
      const add = (cls, text, parent = box) => {
        const el = document.createElement('div');
        el.className = cls; el.textContent = text; parent.appendChild(el); return el;
      };
      add('nca-anomaly-title', 'Estimated anomaly value');
      if (!rewardCache) {
        add('nca-anomaly-foot', rewardPending ? 'Reading live reward bonuses…' : (rewardError ? 'Reward data unavailable; reopen to retry after 60s.' : 'Reward data unavailable.'));
        continue;
      }
      const value = anomalyValue(rewardCache, a);
      for (const [label, data, boost] of [['Credits', value.credits, a.credits], ['XP', value.experience, a.experience]]) {
        if (!boost) continue;
        const line = add('nca-anomaly-line', '');
        const tone = boost > 0 ? 'nca-anomaly-positive' : 'nca-anomaly-negative';
        add('', `Extra ${label} per win`, line);
        add(tone, shortSigned(data.extraPerWin), line);
        if (data.extraTotal !== null) {
          const total = add('nca-anomaly-line', '');
          add('', `Extra ${label} over remaining ticks`, total);
          add(tone, shortSigned(data.extraTotal), total);
        }
        add('nca-anomaly-mult', `${data.before.toFixed(2)}× → ${data.after.toFixed(2)}×`);
      }
      if (!a.credits && !a.experience) add('nca-anomaly-foot', 'No direct credit or XP bonus.');
      const notes = [`Enemy #${fmt(rewardCache.enemyId)}`, 'before tax', a.ticks === null ? 'per winning fight' : '1 win per remaining tick'];
      if (a.hasDownside) notes.push('Other downsides not priced');
      add('nca-anomaly-foot', notes.join(' · '));
    }
  }

  function rankCandidates(candidates, rate) {
    return candidates.map(candidate => ({
      ...candidate,
      xpPerHour: baseRewards(candidate.id).experience * rate * candidate.rate / 100 * 1200
    })).sort((a, b) => b.xpPerHour - a.xpPerHour || b.rate - a.rate || a.id - b.id);
  }

  async function readUpgradeSnapshot() {
    const token = localStorage.getItem('auth.token');
    const [me, rates, combat] = await Promise.all([gameGet('player'), gameGet('rates'), gameGet('combat')]);
    if (token !== localStorage.getItem('auth.token')) throw new Error('Game session changed.');
    const player = playerStats(me);
    const fields = [
      ['damage', player.avgDamage], ['accuracy', player.accuracy], ['armor', player.armor],
      ['evasion', player.evasion], ['hitpoints', player.maxHp], ['critical-hit-chance', player.critFrac * 1000],
      ['critical-hit-damage', player.critDmgMult], ['multi-hit-chance', player.multiFrac * 1000]
    ];
    for (const [name, expected] of fields) {
      const total = combat?.Stats?.find(stat => stat.Stat === name)?.Total;
      if (!Number.isFinite(total) || Math.abs(total - expected) > Math.max(.01, expected * 1e-8)) {
        throw new Error('Combat stats changed during the read.');
      }
    }
    return { player, combat, rate: rewardMultiplier(rates, 'experience', true), at: Date.now(),
      balances: { credits: me.Credits, 'space debris': me.SpaceDebris },
      creditPricing: {
        levels: { 'base damage': me.BaseDamagePurchases ?? 0, 'base armor': me.BaseArmorPurchases ?? 0 }
      },
      debrisPricing: {
        plant: me.PlanetSpaceDebrisUpgrades,
        levels: {
          'critical hit chance': me.CriticalHitChance,
          'critical hit damage': me.CriticalHitDamage,
          'multi-hit chance': me.MultiHitChanceBoost,
          'max hitpoints': me.MaxHitpointsBoost,
          'accuracy boost': me.AccuracyBoost,
          'evasion boost': me.EvasionBoost,
          'weapons mastery boost': me.WeaponsMasteryBoost,
          'armor mastery boost': me.ArmorMasteryBoost
        }
      } };
  }

  function highestPassing(rows, threshold) {
    return rows.reduce((highest, row) =>
      row.rate >= threshold && (!highest || row.id > highest.id) ? row : highest, null);
  }

  function renderCandidates(body, candidates, currentId, threshold) {
    const best = candidates.find(candidate => candidate.rate >= threshold);
    const pushTarget = threshold === PUSH_WIN_RATE ? highestPassing(candidates, threshold) : null;
    body.replaceChildren();
    for (const candidate of candidates) {
      const row = body.insertRow();
      const enemy = document.createElement('th');
      enemy.scope = 'row';
      const labels = [];
      if (candidate === pushTarget) labels.push('Push target');
      if (candidate === best && candidate !== pushTarget) labels.push(pushTarget ? 'XP/hour pick' : 'Recommended');
      if (candidate.id === currentId) labels.push('Current');
      enemy.textContent = '#' + fmt(candidate.id) + (labels.length ? ' · ' + labels.join(' · ') : '');
      row.append(enemy);
      if (candidate === (pushTarget ?? best)) row.classList.add('nca-recommended');
      const win = row.insertCell();
      win.textContent = pct(candidate.rate);
      if (candidate.rate < threshold) {
        win.classList.add('nca-below-threshold');
        win.textContent += ' (below minimum)';
      }
      row.insertCell().textContent = candidate.rounds.toFixed(1);
      row.insertCell().textContent = fmt(Math.round(candidate.xpPerHour));
    }
    return best;
  }

  function createPanel() {
    const panel = document.createElement('details');
    panel.id = ID;
    panel.open = true;
    panel.innerHTML = `<summary>Combat Analysis</summary>
      <div class="nca-actions">
        <div class="nca-control">
          <label for="nca-minimum">Min. win rate</label>
          <select id="nca-minimum" class="nca-threshold">
            <option value="${PUSH_WIN_RATE}">20% · Leaderboard push</option>
            <option value="95">95%</option><option value="99">99%</option>
            <option value="99.5" selected>99.5%</option><option value="99.9">99.9%</option>
            <option value="100">100% simulated</option>
          </select>
        </div>
        <div class="nca-control">
          <label for="nca-ammo-choice">Simulate ammo</label>
          <select id="nca-ammo-choice" class="nca-ammo">
            <option value="">Currently equipped</option>
          </select>
        </div>
        <button type="button" class="nca-analyze">Analyze</button>
      </div>
      <p class="nca-comparison" hidden></p>
      <div class="nca-table" role="region" aria-label="Enemy comparison" tabindex="0" hidden>
        <table><thead><tr><th scope="col">Enemy</th><th scope="col">Est. win rate</th>
          <th scope="col">Avg. rounds</th><th scope="col">Projected XP/h</th></tr></thead><tbody></tbody></table>
      </div>
      <p class="nca-note" hidden></p>
      <p class="nca-status" role="status">Analyze your current enemy and nearby candidates.</p>`;
    const threshold = panel.querySelector('.nca-threshold');
    threshold.value = String(pushMode ? PUSH_WIN_RATE : minimumWinRate);
    threshold.addEventListener('change', () => {
      const selected = Number(threshold.value);
      pushMode = selected === PUSH_WIN_RATE;
      if (!pushMode) minimumWinRate = selected;
    });
    const ammo = panel.querySelector('.nca-ammo');
    for (const [key, shell] of Object.entries(shells)) ammo.add(new Option(shell.name, key));
    const comparison = panel.querySelector('.nca-comparison');
    const button = panel.querySelector('.nca-analyze');
    const table = panel.querySelector('.nca-table');
    const status = panel.querySelector('.nca-status');
    const note = panel.querySelector('.nca-note');
    const report = text => { status.textContent = text; };
    function clearResults() {
      table.hidden = note.hidden = comparison.hidden = true;
    }
    for (const control of [threshold, ammo]) {
      control.addEventListener('change', () => {
        clearResults();
        report('Select Analyze to run the updated simulation.');
      });
    }
    button.addEventListener('click', async () => {
      if (busy || !combatSession) return;
      const { signal } = combatSession;
      busy = threshold.disabled = ammo.disabled = button.disabled = true;
      clearResults();
      report('Reading combat and reward stats…');
      try {
        const token = localStorage.getItem('auth.token');
        const [me, rates] = await Promise.all([gameGet('player'), gameGet('rates')]);
        const player = playerStats(me);
        const selectedShell = ammo.value || player.shell;
        const changed = selectedShell !== player.shell;
        const simulated = changed ? ammoStats(player, await gameGet('combat'), selectedShell) : player;
        const minimum = Number(threshold.value);
        const projectedRate = rewardMultiplier(rates, 'experience', true);
        const simulate = stats => scan(stats, minimum, message => {
          report(`${shells[stats.shell].name}: ${message}`);
        }, signal);
        const baseline = await simulate(player);
        const candidates = rankCandidates(changed ? await simulate(simulated) : baseline, projectedRate);
        if (!panel.isConnected) return;
        if (localStorage.getItem('auth.token') !== token) throw new Error('Game session changed. Analyze again.');
        const best = renderCandidates(table.querySelector('tbody'), candidates, player.enemyId, minimum);
        const notes = [`Simulated ammo: ${shells[selectedShell].name}`,
          '1 fight per 3 seconds · current XP modifiers'];
        if (selectedShell !== 'standard') {
          const magazine = !changed && player.ammo !== null ? `${fmt(player.ammo)} rounds loaded · ` : '';
          notes.push(magazine + 'assumes ammo stays active');
        }
        if (shells[selectedShell].piercing || (changed && shells[player.shell].piercing)) {
          notes.push('Piercing effect unavailable');
        }
        if (candidates.some(row => row.id > 3000) || baseline.some(row => row.id > 3000)) {
          notes.push('Enemy stats above #3,000 are extrapolated');
        }
        if (changed) {
          comparison.textContent = `${shells[player.shell].name} → ${shells[selectedShell].name}. ` +
            compareCutoffs(highestPassing(rankCandidates(baseline, projectedRate), minimum),
              highestPassing(candidates, minimum));
          comparison.hidden = false;
        }
        note.textContent = notes.join(' · ');
        table.hidden = note.hidden = false;
        report(best ? `Updated ${new Date().toLocaleTimeString()}` : 'No candidate met the minimum win rate.');
      } catch (error) {
        report(error.message);
      } finally {
        busy = threshold.disabled = ammo.disabled = button.disabled = false;
      }
    });
    return panel;
  }

  function refresh() {
    if (!combatSession) return;
    const selector = document.querySelector('.select-enemy[data-tour="battle"]');
    const host = selector?.parentElement;
    const result = host?.querySelector('.win.text-center');
    if (location.pathname !== '/battle' || !host) {
      panel?.remove();
      panel = null;
    } else {
      panel ??= createPanel();
      const anchor = result ?? selector;
      if (panel.previousElementSibling !== anchor) anchor.after(panel);
    }
    updateAnomalyPopovers();
    upgradeAdvice?.reconcile();
  }

  if (typeof document === 'undefined') return;
  if (typeof createUpgradeAdvice === 'function') {
    upgradeAdvice = createUpgradeAdvice({
      readSnapshot: readUpgradeSnapshot,
      getThreshold: () => minimumWinRate,
      simulate: async (player, rate, threshold, signal, screening = false) => {
        const rows = rankCandidates(await scan(player, threshold, () => {}, signal, screening), rate);
        const best = rows.find(row => row.rate >= threshold);
        return best && { ...best, cutoffId: highestPassing(rows, threshold).id };
      }
    });
  }
  let pending = false;
  const observer = new MutationObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      refresh();
    });
  });
  function applySetting(enabled) {
    if (enabled && !combatSession) {
      combatSession = new AbortController();
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      refresh();
    } else if (!enabled && combatSession) {
      combatSession.abort();
      combatSession = undefined;
      observer.disconnect();
      upgradeAdvice?.clear();
      panel?.remove();
      panel = null;
      rewardCache = null;
      rewardAttempt = 0;
      document.querySelectorAll('.anomaly-wrapper > .nca-anomaly-value').forEach(node => node.remove());
    }
  }
  let settingChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.combatAnalysisEnabled) return;
    settingChanged = true;
    applySetting(changes.combatAnalysisEnabled.newValue !== false);
  });
  void chrome.storage.local.get('combatAnalysisEnabled').then(settings => {
    if (!settingChanged) applySetting(settings.combatAnalysisEnabled !== false);
  }).catch(() => {});

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && combatSession) upgradeAdvice?.reconcile();
  });
  window.addEventListener('storage', event => {
    if (event.key !== 'auth.token' && event.key !== 'nww-device-id' && event.key !== null) return;
    upgradeAdvice?.clear();
    rewardCache = null;
    rewardAttempt = 0;
    panel?.remove();
    panel = null;
    refresh();
  });
})();
