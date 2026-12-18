// The scan process for tests/scan/compare.test.mjs: bundled with Vite into one IIFE.
export { readPages, visaLike, noZone, visaFound } from '../../src/scan-process/read';
export { workerFields } from '../../src/scan-process/worker';
export { isValidIsraeliId, normDate, normDigits } from '../../src/scan-process/ids';
export { pickName, mrzNames } from '../../src/scan-process/names';
export { readers, timedCall, AI_ABORT_MS, AI_TIMEOUT_ERROR } from '../../src/scan-process/ai';
export { mergeVisa, passKey, visaDateIso, visaWorkerFields } from '../../src/scan-process/visa';
export { fitSize, AI_COPY_MAX, DETECT_MAX } from '../../src/scan-process/shrink';
export { cropFields, cropField } from '../../src/scan-process/crop';
