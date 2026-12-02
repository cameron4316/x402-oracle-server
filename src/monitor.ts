// Standalone monitor process:  pnpm monitor
// Run this SEPARATELY from the API so your observation history keeps accruing even while you
// restart/iterate on the paid server. This is the time-critical, can't-be-backfilled piece —
// start it as early as possible and keep it running.
import { dirname, join } from 'node:path';
import { CONFIG } from './config.js';
import { loadStates, saveStates } from './checks/reliability/target-lifecycle.js';
import { startMonitor } from './checks/reliability/monitor.js';
import { pinnedDispatcher } from './checks/reliability/pinned-fetch.js';
import { reliabilityMonitorStore, reliabilityTargetRegistry } from './checks/reliability/index.js';

console.log(
  `[monitor] starting — ${CONFIG.monitorTargets.length} configured target(s) plus any enrolled ` +
    `on-demand, every ${CONFIG.monitorIntervalSeconds}s`,
);
console.log(`[monitor] writing to ${CONFIG.observationLog}`);
// Refuse to start if probe connections cannot be pinned to the addresses that were checked
// (pinned-fetch.ts): better no observations than probes that could be steered to a private address.
await pinnedDispatcher();
const stateFile = join(dirname(CONFIG.observationLog), 'target-state.json');
console.log(
  `[monitor] ${CONFIG.monitorConcurrency} host(s) at a time; an on-demand target that has not asked for payment in ` +
    `${CONFIG.monitorOnDemandGraceDays} day(s) is dropped (state in ${stateFile})`,
);
console.log(`[monitor] tamper-evident chaining ${CONFIG.chainObservations ? 'on' : 'off'}`);
startMonitor({
  targets: () => reliabilityTargetRegistry.list(),
  intervalSeconds: CONFIG.monitorIntervalSeconds,
  store: reliabilityMonitorStore,
  concurrency: CONFIG.monitorConcurrency,
  chainLogPath: CONFIG.chainObservations ? CONFIG.observationLog : null,
  lifecycle: {
    seeds: new Set(CONFIG.monitorTargets),
    graceDays: CONFIG.monitorOnDemandGraceDays,
    load: () => loadStates(stateFile),
    save: (states) => saveStates(stateFile, states),
    remove: (target) => reliabilityTargetRegistry.remove(target),
  },
});
