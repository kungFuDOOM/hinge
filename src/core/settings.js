// Ported from BVS src/core/settings.js: same 0.2–3x sensitivity range, HINGE storage keys.
const KEY = 'hinge-sensitivity';
const FLASH_KEY = 'hinge-flash';
export const SENS_MIN = 0.2, SENS_MAX = 3;

const valid = (v) => (Number.isFinite(v) && v > 0 ? Math.min(SENS_MAX, Math.max(SENS_MIN, v)) : 1);
const unit = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1);
const read = (k) => { try { return parseFloat(localStorage.getItem(k)); } catch { return NaN; } };
const write = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };

/** Player preferences, persisted when storage is available. */
export const settings = {
  sensitivity: valid(read(KEY)),
  setSensitivity(v) { this.sensitivity = valid(v); write(KEY, this.sensitivity); },
  /** Photosensitivity: scales the shift flash and chromatic spike (design doc 13.3). */
  flash: (() => { const v = read(FLASH_KEY); return Number.isFinite(v) ? unit(v) : 1; })(),
  setFlash(v) { this.flash = unit(v); write(FLASH_KEY, this.flash); },
};
