import path from 'path'
import os from 'os'

// Read scan configuration from process.env at CALL time, not module-eval
// time: the Settings dialog updates process.env after saving .env.local, and
// module-level constants in preloaded route modules would never see it
// (the compiled desktop app preloads all routes at boot and never restarts).
export function getScanRoots() {
  return (process.env.SCAN_ROOTS || path.join(os.homedir(), 'Projekty'))
    .split(',').map(s => s.trim()).filter(Boolean)
    // A root listed twice (e.g. `~/Projekty,…,~/Projekty`, easy to end up with
    // after editing SCAN_ROOTS in Settings) would scan every project under it
    // twice and write each one to the JSONL twice.
    .filter((root, i, all) => all.findIndex(r => path.resolve(r) === path.resolve(root)) === i)
}

export function getBaseDir() {
  return process.env.BASE_DIR || path.join(os.homedir(), 'Projekty')
}
