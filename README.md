# Now We Wait Desktop Companion

Beta Chrome extension for viewing Industry status, planning production, and comparing combat setups in Now We Wait.

## Install Beta 2

1. Download `now-we-wait-desktop-companion-beta-2.zip` from [Beta 2](https://github.com/dwhite78/now-we-wait-desktop-companion/releases/tag/v0.5.15-beta.2) and extract it.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Select **Load unpacked** and choose the extracted folder containing `manifest.json`.
4. Sign in to Now We Wait with your own account. Refresh the game tab if it was already open. Pin the Companion and click its toolbar icon to open the side panel.

To update an existing unpacked install, extract the new version into your installed folder, select **Reload** on the extension card, then refresh the game tab.

## Industry

The companion checks Refineries, Foundries, Workshops, and Manufacturing Plants together about once a minute. It uses the signed-in game tab’s production reader and can check while you are on Battle or another game page. The toolbar icon glows and shows the ready count. The **Batch ready alerts** switch controls desktop notifications.

Industry opens with **Batch ready** and **Ready to start** expanded. **Needs attention** and **Running** can be expanded on demand. Select a factory row to see its production details. Use **Waiting on inputs** in Batch ready to open a card with the next recipe, material stock, per-run amounts, and any confirmed shortfall. The toolbar and desktop alerts count buildings that can start immediately.

The header counts down to when the worker will next request fresh production data for the selected tab. The panel checks for cached updates and tab changes every five seconds. Chrome may delay refreshes when it sleeps or pauses the game tab.

Use **Open building** in the details or flyout, or click a desktop alert, to open the building in the existing game tab. The opened building gets a teal highlight for three seconds. Press **Start next batch now** yourself.

**Settings** contains the desktop alert switch and the saved sort preference for rows within each status group.

## Combat Analysis

On **Battle**, expand **Combat Analysis**, set a minimum win rate, and select **Analyze**. The Companion compares the current enemy with candidates near the simulated win-rate cutoff. It ranks them by projected XP/hour, with a recommendation among candidates that meet the threshold. The projection assumes one fight per three seconds and uses the current XP modifiers. Use observed fights to confirm the recommendation, especially with limited ammo or extrapolated enemy stats above #3,000.

Choose **20% · Leaderboard push** to highlight the highest modeled enemy that meets that threshold. The XP/hour pick is labeled separately, and upgrade advice retains the last farming threshold.

**Simulate ammo** defaults to the equipped shell. Choose any shell to compare its estimated enemy cutoff and projected XP/hour at the cutoff with the current loadout, even when that shell is out of stock. Special-ammo simulations assume the shell remains available. The simulator applies damage and accuracy bonuses. It displays a warning when an armor-piercing shell is part of the comparison because enemy mitigation is unavailable.

Game anomaly popups include estimated extra XP and credits per win and over the remaining ticks. The totals assume one win per tick and are before tax. This comparison excludes indirect effects such as reduced combat stats.

Both features only read player and reward data using the existing signed-in game session and display estimates. They do not select enemies, start fights, or change the account. The combat simulation and anomaly calculations are adapted from [Combat Advisor v1.0.4](https://greasyfork.org/en/scripts/609554-now-we-wait-combat-advisor/code). (If the author requests for me to take this extension down, I will be happy to do so)

### Upgrade advice

On **Ship Upgrades** or **Space Debris Upgrades**, set your quantities and select **Compare ship upgrades** or **Compare debris upgrades**. Each card shows the effective stat gain from its quote, followed by the estimated enemy-level gain at the selected win-rate cutoff and the projected XP/hour change. The Companion compares affordable combinations of the shown quotes and fully simulates the strongest candidates. Cards in the top modeled bundle glow green. Changing a quote clears the manual comparison and waits for another click.

Select **Include in preview** on any cards to compare their combined cost, cutoff, and XP/hour. The extension applies the selected gains together to one simulated ship. The projected XP/hour uses the best modeled farming target that meets your minimum win rate and can differ from the highest qualifying enemy.

Select **Find best quantities** to search for a new allocation from the current currency balance. The optimizer checks the relevant pricing formula against the game’s displayed quotes. Debris pricing uses your Recycling Plant level. Ship pricing uses the geometric credit curve and the stat gains for each 1,000-purchase block. Modeled credit costs round up for budget checks.

The winning cards show how many levels to buy. If **Other tested allocations are close** appears, expand it to compare the fully simulated finalists. The optimizer leaves the sliders and preview selections unchanged, and the suggested quantities stay visible while you enter them.

The two pages share a combat snapshot for up to two minutes in the same game tab. A purchase attempt or a detected upgrade-level change invalidates it. If the Companion cannot read a fresh snapshot, it clears the advice. Check that you are signed in and that Battle shows your stats, then return to the upgrade screen and use either comparison button.

## Production Planner

Expand **Production Planner** in the side panel, choose a commodity, and enter the desired output. Each ingredient links to its own recipe and prefills the missing quantity when stock is known. Liquids let you choose the ore source and show the other outputs from the same refinery run. **Use Production contract target** imports the sidebar's displayed target. Check the contract's remaining progress and display rounding before relying on that quantity.

The planner uses the bundled [recipe catalog](industry-production-chains.json) for recipes and uses the signed-in production feed for current inventory, yield, effective runtime, and factory limits when available. The estimated batch time uses the account's current recipe speed, including research. A finishing job or standing order shows its own live timestamp or blocker. The batch estimate excludes waiting, standing-order cooldowns, and time spent making ingredients.

**Settings → Combat Analysis** hides the battle panel, upgrade advice, and extended anomaly details and stops their data reads. **Settings → Production Planner** hides the planner and stops its snapshot requests. Both switches are on by default and are independent of the existing Industry panel and batch-ready alerts.

## Privacy

The Companion uses your signed-in Now We Wait session to read combat stats, reward rates, factory status, inventory, and the displayed Production contract. Combat Analysis uses the session token and game device ID only to authenticate requests to the official game backend. The extension does not retain those credentials. Factory and inventory snapshots are held in Chrome session storage, and preferences are saved locally. There is no analytics or third-party reporting.

When reporting a beta issue, omit account credentials, tokens, and private screenshots or logs.
