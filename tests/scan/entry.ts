// The scan process for tests/scan/compare.test.mjs: bundled with Vite into one IIFE.
export { readPages, visaLike, noZone, visaFound } from '../../src/scan-process/read';
export { workerFields } from '../../src/scan-process/worker';
export { isValidIsraeliId, normDate, normDigits } from '../../src/scan-process/ids';
export { pickName, mrzNames } from '../../src/scan-process/names';
export { readers } from '../../src/scan-process/ai';
export { mergeVisa, passKey, visaDateIso, visaWorkerFields } from '../../src/scan-process/visa';
