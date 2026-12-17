// A visa sticker's zone (docs/scan.md → Visas; ICAO 9303 part 7, MRV-A / MRV-B): src/scan-process/mrz.ts
// parseMrz(text, year, 'visa') / mrzFields read the visa's own number (characters 1–9 of line 2, with its check
// digit — the visa's number, not the holder's passport), the birth date and the valid-until date only where their
// check digits are right, the sex only when all three are (an MRV has no composite check digit), mended by position
// as a passport's zone is. A passport's zone is never read as a visa's, nor a visa's as a passport's. Only in shadow:
// nothing of it goes into the worker window. Every value below is made up (the check digits computed for them).
//
//   node tests/scan/mrz-visa.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false,
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2019',
    lib: { entry: path.join(ROOT, 'src/scan-process/mrz.ts'), formats: ['iife'], name: 'Mrz', fileName: () => 'mrz.js' } },
});
const code = (Array.isArray(res) ? res : [res]).flatMap(r => r.output).find(o => o.type === 'chunk').code;
const ctx = {};
vm.createContext(ctx);
vm.runInContext(code + '\nthis.Mrz = Mrz;', ctx);
const { parseMrz, mrzFields } = ctx.Mrz;

const L1 = 'V<ISRTESFAY<<SAMPLE<YONAS<<<<<<<<<<<<<<<<<<<';
const L2 = 'B101234565ERI9002155M2712310P1234567<<<<<<<<';
const L1F = 'VBISRSANTOS<<MARIA<CLARA<<<<<<<<<<<<<<<<<<<<';
const L2F = '4A77654326PHL8511032F2806309<<<<<<<<<<<<<<<<';
const visa = (l1, l2) => JSON.parse(JSON.stringify(mrzFields(parseMrz(`${l1}\n${l2}`, 2026, 'visa'))));
const CASES = [
  ['MRV-A, every check digit right', visa(L1, L2), { visa: true, allChecks: true, visaNo: 'B10123456', validUntil: '31/12/2027', docDob: '15/02/1990',
    docSex: 'M', docSurname: 'TESFAY', docGiven: 'SAMPLE YONAS', nationality: 'ERI' }],
  ['a second visa, F', visa(L1F, L2F), { visa: true, allChecks: true, visaNo: '4A7765432', validUntil: '30/06/2028', docDob: '03/11/1985',
    docSex: 'F', docSurname: 'SANTOS', docGiven: 'MARIA CLARA', nationality: 'PHL' }],
  // the reader saw O for 0 in the number and in the birth date: mended by position and by the number's check digit
  ['misreads mended', visa(L1, 'B1O1234565ERI9OO2155M2712310P1234567<<<<<<<<'), { visa: true, allChecks: true, visaNo: 'B10123456', validUntil: '31/12/2027',
    docDob: '15/02/1990', docSex: 'M', docSurname: 'TESFAY', docGiven: 'SAMPLE YONAS', nationality: 'ERI' }],
  // a wrong check digit on the valid-until date: no date, and no sex (it has no check digit of its own)
  ['wrong valid-until check digit', visa(L1, L2.slice(0, 27) + '8' + L2.slice(28)), { visa: true, allChecks: false, visaNo: 'B10123456', docDob: '15/02/1990',
    docSurname: 'TESFAY', docGiven: 'SAMPLE YONAS', nationality: 'ERI' }],
  // a wrong number check digit: no number
  ['wrong number check digit', visa(L1, L2.slice(0, 9) + '7' + L2.slice(10)), { visa: true, allChecks: false, validUntil: '31/12/2027', docDob: '15/02/1990',
    docSurname: 'TESFAY', docGiven: 'SAMPLE YONAS', nationality: 'ERI' }],
  // an Israeli visa sticker's zone: its number the first nine digits of the printed one (made up: 991-2345678-25),
  // the birth date with its month and day unknown (880000 — the check digit counted on it as printed): the year only,
  // and the check digits still all right (so the sex is given); no passport number in the zone
  ['a birth date with month and day 00', visa('V<ISRSAMPLE<<TESTNAME<<<<<<<<<<<<<<<<<<<<<<<<', '9912345678ERI8800000M2901318<<<<<<<<<<<<<<<<'),
    { visa: true, allChecks: true, visaNo: '991234567', validUntil: '31/01/2029', dobYear: '1988', docSex: 'M', docSurname: 'SAMPLE', docGiven: 'TESTNAME', nationality: 'ERI' }],
  // MRV-B: line 2 of 36, the same fields
  ['MRV-B', visa(L1.slice(0, 36), L2.slice(0, 36)), { visa: true, allChecks: true, visaNo: 'B10123456', validUntil: '31/12/2027', docDob: '15/02/1990',
    docSex: 'M', docSurname: 'TESFAY', docGiven: 'SAMPLE YONAS', nationality: 'ERI' }],
];
let failed = 0;
for (const [name, got, want] of CASES) {
  try { assert.deepEqual(got, want); } catch {
    failed++;
    console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
}
// a visa's zone is never a passport's, nor a passport's a visa's
const TD3 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<\nL898902C36UTO7408122F1204159ZE184226B<<<<<10';
const apart = { visaAsPassport: parseMrz(`${L1}\n${L2}`, 2026), passportAsVisa: parseMrz(TD3, 2026, 'visa'), passport: parseMrz(TD3, 2026)?.kind };
try { assert.deepEqual(JSON.parse(JSON.stringify(apart)), { visaAsPassport: null, passportAsVisa: null, passport: 'passport' }); } catch {
  failed++;
  console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL kinds kept apart: ${JSON.stringify(apart)}`);
}
if (failed) process.exit(1);
console.log(`visa zone: ${CASES.length} cases and the kinds kept apart`);
