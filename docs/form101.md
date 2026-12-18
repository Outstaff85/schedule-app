# Form 101 (PDF)

How a worker's Form 101 PDF is built — on request, never stored until it is signed (documents plan N4,
[documents-plan.md](documents-plan.md)).
- **Nothing unsigned is stored.** A scan leaves on the worker only its pages (one JPEG each) and the signature (a PNG) in Firebase Storage ([contracts.md](contracts.md) → Scanned pages): `aiFillForm101()` in `src/manager/page/form101.ts`.
- **The preview and Download data** are built on request by the `worker_docs` function (`functions/workerdocs.py`, [workers.md](workers.md) → Download data): the app sends the values (`form101Payload(worker, isId, profile)` in `src/manager/logic/form101.ts`, pure), the server adds the stored pages, the worker's current visa and the scan's signature and builds with the current frozen builder (`functions/builders/`).
- **What the printed Form 101 holds, in order** (owner, 2026-12-17): the form's own two pages; the A4 ID sheet (the ID card's front and back and the ספח, or the passport — its second page beside the first — and a ספח when scanned); each other scanned page on an A4 of its own; then **the worker's visa** — its current `visa` document (of the worker's `docs[]` entries of type visa, only the latest upload: `current_visa` in `functions/signing.py`, the app's `currentDocs` rule), each of its pages on an A4 of its own captioned **Visa** in the attached pages' language. A worker with no visa: nothing more. The visa is no Form 101 field: nothing on the form's own two pages changes. The preview and Download data attach it in the live code (`idsheet.add_visa`); a signing freezes it and builds it with b5 (The builders, below). The Workers list's Form 101 button opens it (`ManagerBridge.openForm101`: a signed worker's stored signed Form 101, or a file kept from before N4 (`form101KeptInFile`, below) as it is, else this preview). The preview's signature is the scan's (`sigFileId`, else the old sidecar's `sigPng`), never a signing's.
- **The signed Form 101** is built and stored by the server at signing (`functions/signing.py`, [contracts.md](contracts.md) → Signing); it is the only Form 101 kept.
- **`fill_form_101`** (`functions/main.py`) builds nothing any more: it answers `{"ping":true}` (the warm-up), `{"ping":true,"selftest":true}` (the builders' self-check below) and `{"error":"E_RELOAD"}` (410) to every other call, so a device that has not reloaded since N4 fails loudly instead of storing a PDF. It stays as the warm-up and the builders' self-check endpoint (documents plan N6: its sign-in gate `_gate_response` is gone, there being nothing left behind it).

**Before touching field rects or the template:** read and update [form101-field-map.md](form101-field-map.md) (every AcroForm field: name, rect, Hebrew label, meaning).

**Language:** everything printed on the form's own two pages is Hebrew. The only exception there: a foreign-passport worker's or spouse's given name and surname stay in Latin letters. The rule covers only those two pages (owner, 2026-10-31): the pages attached after them, the scan pictures and their captions, do not fall under it, so the English captions by position (`Document scan`, `Document`) stay as they are, and the sheet by kind has the language below.

## What a scan saves (`aiFillForm101`)

`aiFillForm101(isId, workerId)` stores what a scan of this session gave the worker; it builds no PDF. `isId` is the
document type being saved: the worker window's save passes the type of the form (`fields.docType` — a rescan that found
a passport stores a passport scan), and the save writes it onto the worker.

| Path | Function | What is stored |
|---|---|---|
| New worker saved | `autoUploadWithRetry()` (one retry after 1.5 s), the window shows the upload progress | the live scan globals: `window.__aiScanImage`, `__aiPacketOtherPages`, the signature pad (`__wCapturedSigPng`) |
| Worker rescanned in this session (`__aiRescannedWorkerId`) | `autoUploadWithRetry()` | the live scan globals |
| A signature drawn for an existing worker not rescanned now | `storeWorkerSignature(id, png)` (`ManagerBridge.saveSignature`) in the background; a toast only when it fails | the signature alone, the pages kept as stored — never the live globals, which may belong to another scan |
| — a worker with signed documents (`signedAt`) | `storeWorkerSignature` stores nothing: the signing's signature and signed Form 101 change only by a new signing ([contracts.md](contracts.md) → Signing); a rescan stores its pages | — |
| A field printed on the form changed, the firm profile changed | nothing: the form is built from the record and the firm's profile as they are whenever it is opened, downloaded or signed | — |

The live path reads the live globals (the scan image, `__aiPacketOtherPages`, `__wCapturedSigPng`, `__aiRescanWorkerId`)
into locals before its first `await` and clears the pages and the signature at its end. A scan that brought nothing new
(a worker added by hand with no signature) stores nothing. **Rescan without new extra pages:** a part the scan did not
bring (the other pages, the signature) keeps its stored file (`saveScanPages`' `keep`), nothing is downloaded; a worker
still on the old sidecar has its pictures read back first and split into pages. The scan's contract pages go to the
worker's documents (`saveScanContract`).

## The values (`form101Payload`)

Everything comes from the saved worker record; the app sends them with a preview, Download data and a send to sign.

| Value | Source |
|---|---|
| `isId`, `isIsraeli` | `docType !== 'passport'` |
| `surname`, `given`, `dob`, `sex`, `no` | the worker's ID or passport fields (`no` = `workerDocId`) |
| `signDate` | `DD/MM/YYYY` of `createdAt` (else today); the server drops it from a payload and sets its own: at a signing the worker's `createdAt` too (`form101_date`, `functions/signing.py`; owner, 2026-12-08), unless a login with the right fixed the date at the send; the signing day only for a worker with no `createdAt` |
| `workerPhone`, `incomeType`, `otherIncomeType` | worker |
| `employer` | `{companyName, street, streetNumber, city, phone, deductionsFileNumber}` from the firm profile, refreshed from the server first when the session's copy is over 5 minutes old (`refreshTenantProfile`; also run 4 s after the app opens) |
| `street`, `houseNumber` | the street (`workerAddress`) and the house number apart, so a number such as `12א` or `12/3` is printed whole |
| `address` | street + house number in one string (for an older server; the PDF uses `street` / `houseNumber` when they are sent) |
| `city`, `marital`, `workStart` (the worker window's start date: `startDate`, else `workStartDate`), `healthFund`, `children` | worker — for both document types |
| `spouse` | `{surname, given, idNo, dob, income}` when any spouse field is set |

The signature and the pages are never sent: the server reads them from Storage (`worker_docs`: the scan's signature
`sigFileId` on a preview, never a signing's; the signing: its own).

## The builders (`functions/builders/`)

A builder version gives the same bytes from the same inputs, for good, so that a signing can be proved by its inputs (docs/documents-plan.md → S1, S4). `BUILDER_VERSION` is `b5`. Every version stays in `BUILDERS` for what was signed with it, and the self-check covers them all.

- **b2 (the attached sheet's language):** `sheets_b2.py` and `form101_b2.py` are b1's files with one change: the sheet's words (the title, each picture's caption, the missing ספח's, the other pages') in `sheetLang`, English from the left or Hebrew from the right, in Heebo, which has Latin letters. Hebrew is b1's bytes exactly, and any language but Hebrew reads English, as the app does for Russian. The two form pages are the same in every language. A version is a set of files, and b2's contract is **b1's file**, `contract_b1.py`, since its bytes did not change: `BUILDERS['b2']` says so, and a part's `builder` names the version, never a file. `CAPTIONS` is a list in the frozen file, not read from `i18n/he.json`, because a dictionary edit must not change a signed document; a test holds them equal.
- **b3 (a passport on one sheet, owner 2026-12-07):** `sheets_b3.py` and `form101_b3.py` are b2's files with one change: a passport worker's sheet holds the passport's second page too, beside the first (a foreign passport has no ספח, so its two pages go on one A4; a ספח scanned anyway joins them); and the form is filled on the template `v2.pdf`, the owner's placing of the fields, the signature in its `sign` field. An Israeli ID card's sheet is as in b2 — the ID sheet's and the contracts' cases are b2's bytes in b3 (`test_b3_lays_a_passport_s_second_page_on_the_sheet_and_leaves_the_id_card_as_b2`, `test_b3_fills_the_template_v2_with_the_signature_in_its_sign_field`); the live `functions/idsheet.py` (previews, Download data) follows the same rule. The contract stays b1's file.
- **b4 (the template v3, owner 2026-12-10):** `form101_b4.py` is b3's file with one change: the form is filled on `v3.pdf`, the owner's v2 with three fields moved a little (`addr_number`, `aliyah`, `id_top2`; the same 104 names). The sheet and the contract are b3's (`sheets_b3.py`, `contract_b1.py`), to the byte.
- **b5 (the visa attached, owner 2026-12-17):** `sheets_b4.py` and `form101_b5.py` are b4's files with one change: an `extraPages` entry of kind `visa` (its `b64` the visa document's file, a PDF or a picture) goes after every other attached page — after the sheet and the other pages laid out as in b4, by kind or, for an older caller, by position — each of its pages on an A4 of its own captioned **Visa** / **ויזה** in `sheetLang` (`sheets_b4.add_visa`; a PDF's pages drawn as pictures at 150 dpi, at most 2400 px, in the frozen file, so the same file always gives the same page; strict: a visa that cannot be drawn raises `NotPlaced`). `CAPTIONS` gains `visa` (held equal to `i18n/he.json` and to the live `idsheet.py`). Without a visa entry b5 is b4's bytes exactly (`test_b5_without_a_visa_is_b4_to_the_byte`); the template is `v3.pdf` and the contract `contract_b1.py`. `builders.takes_visa(version)` says which versions attach it (b5 on): `build_form101` drops a visa entry from a payload of an older version, so nothing signed before can ever take one.
- **Which version builds:** `builders.build_form101(p)` builds with the version `p.builder` names (never printed, never in the `/ID`'s hash), else the current one. A signing freezes `lang` and `builder` at `sign`, and every retry uses them whatever language the page is in by then. `view` shows the language the page sends, and the page signs in that same language, the one the documents were shown in. A page that sends no language (open since before b2), or a signature frozen without one, stays on b1's Hebrew. `signing` records the version on the Form 101 part (`parts.form101.builder`); the contract part has none, since it is still filled by `contracts.fill` (until S4).

- **Frozen:** `form101_b1.py` … `form101_b5.py` (the Form 101 build, the only copies), `contract_b1.py` (a copy of `contracts.fill` and every helper and mark it runs, the firm's signature and stamp and a client's `sign_mark` included; `contracts.py` stays free to change) and `sheets_b1.py` … `sheets_b4.py` (copies of the A4 ID sheet of `idsheet.py`, which stays free to change for the previews and the bundle). They are copies, never wrappers, and never edited: a change is a new file (`*_b2.py`), a new entry in `BUILDERS` and `LOCKED` (`builders/__init__.py`), new golden hashes. `contract_b1` and `sheets_b1` have no caller in the signing yet: S4 moves the signing to them; today `signing._pdf` still fills with `contracts.fill`.
- **The fixed save:** `tobytes(..., no_new_id=True)`, with the trailer `/ID` set to the first 16 bytes of the input manifest's SHA-256 (`manifest_sha256`), or, with no manifest (nothing signed yet), of a hash of the inputs. Without it MuPDF writes a new random id on every save. A font subset's name needs nothing: `doc.subset_fonts()` is MuPDF's own subsetter, which names a subset from the font's data (`random.choices` is only in PyMuPDF's old `fallback=True` path, which needs fontTools and is not used).
- **Inputs instead of the clock:** the tax year is `taxYear`, else the year of `signDate`, and only then this year. `contract_b1.fill` reads no clock: `{{today}}` comes from the caller's values.
- **Strict mode:** `build_form101_pdf(p, strict=True)` raises `NotPlaced` (a `ValueError`) when the signature or a page cannot be placed, a picture Pillow cannot decode whole included (a truncated JPEG, which MuPDF alone would show), and `NoTaxYear` when neither `taxYear` nor a readable `signDate` is there, never the clock. The signing and the move to another firm build strictly at `send`, `view`, `sign` and `build` ([contracts.md](contracts.md) → Signing). A lenient build (a preview, Download data): what could not be placed is left out and counted in `report["dropped"]` (`report`: a dict the caller passes); `worker_docs` adds it to its own `X-Dropped`.
- **Template and font:** `FORM101_TEMPLATES` and `FONT_SHA256` (`builders/__init__.py`), checked when `builders` is imported: a wrong file stops every build (and the builders' self-check after each deploy), which the tests see first. `functions/main.py` imports `builders`, `contracts`, `signing` and `workerdocs` only inside the handlers that need them, so `scan_feedback` and `fill_form_101`'s warm-up never load the PDF stack (pymupdf, bidi, PIL).
- **Pinned libraries:** `LOCKED` names the versions in a builder's bytes (pymupdf, MuPDF, python-bidi, Pillow), as `functions/requirements.lock` pins them; moving one is a new builder version ([backend.md](backend.md) → The lock file).
- **The input manifest:** `builders/manifest.py` writes canonical JSON (sorted keys, no spaces, UTF-8) and hashes it; tested here, used from S4 on.
- **The golden hashes:** `builders/selftest.py` holds fixed inputs (made-up values, constant pictures); `tests/auth/builder_golden.json` holds their output hashes ([backend.md](backend.md) → The golden hashes).

## Building the PDF (`build_form101_pdf`, functions/builders/form101_b2.py)

- **Template:** `functions/assets/form101/v3.pdf` (b4: the owner's v2 with three fields moved, 2026-12-10) beside `v2.pdf` (b3: the owner's placing of the fields, 2026-12-07) and `v1.pdf` (b1, b2), with the Heebo font (`functions/assets/heebo-hebrew.ttf`). These are the only copies. A new template is a new file beside them (`v4.pdf`), with a new builder version; a template is never replaced.
  - The template's fields use the PDF's own Helvetica (`/Helv` in their `DA` and the form's `DR`), so the template carries no font file for them: ~95 KB, and a filled form without scans ~170 KB. It once carried the whole Calibri for 47 fields (586 KB in every Form 101) that the `garbage` clean-up could not drop, because the fields named it. `tests/auth/test_form101_template.py` keeps the template under 200 KB.
- **`Form101Builder`** addresses fields by their AcroForm names.
  - **Hebrew text:** `set_hebrew()` sets the value, blanks the field's own appearance, and draws the text by hand. PyMuPDF has no RTL shaping, so the text goes through `bidi.get_display()` and is right-aligned.
  - **Plain text:** `set_text()` keeps PyMuPDF's own appearance (fine for left-to-right text). `set_text_centered()` draws it centered by hand (the house number).
  - **Digits:** `set_comb(name, value, max_len, size)` — comb fields, one digit per box.
  - **Checkboxes:** `check(name)` blanks the box and draws a blue tick inside the checkbox's own rectangle, with no offset.
  - **Positions:** every field is filled exactly at its rectangle in the template; fields are moved in the PDF itself (there is no position correction in code).
- **What is filled:**
  - **Header:** surname and given name; date of birth (`_ddmmyyyy` → 8 boxes, zero-padded); `id_top2` (an Israeli ID as below); the tax year (`_tax_year`, above). A signing prints the year of its signing date; a preview has no `signDate` and prints this year.
  - **Employer:** name, address (street + number + city), phone, deductions file — digits only, the last 8 in the 8 boxes (the form prints the leading 9 itself).
  - **Sex:** `sex_male` / `sex_female`. Kibbutz member `cb_p1_1` is always ticked ("no").
  - **Israeli ID:**
    - `resident_yes` and `resident_h`;
    - the worker's ID in `employer_zeut_num` (`_israeli_id`: digits only, an 8-digit ID zero-padded to 9) — the field is misnamed: by position it is the worker's own ID;
    - marital status if set;
    - start date (`Date_start_work`);
    - health fund (`hf_yes` plus the Hebrew name, `HEALTH_FUND_HE`).
  - **Passport:** `resident_no`; marital status (single unless set — a new passport worker's window already shows single, `formOf`; a supplier's passport scan saves it); `passport_no` (13 boxes — for a worker made from a visa alone, the passport number the visa prints); start date; health fund (Maccabi unless set for a new passport worker, the same way — owner, 2026-12-17).
  - **Income:** `INCOME_TYPE_CB`. Other income: `none` → `cb_p1_10`; otherwise `cb_p1_11` plus `OTHER_INCOME_CB`.
  - **Address:** `addr_street` / `addr_number` from `street` / `houseNumber` (an older caller's one `address`, or a `street` that still holds the number while `houseNumber` is empty — an older record — is split by `_split_street`) and `addr_city`, for both document types.
  - **Children:** up to 6 rows (`CHILD_FIELD_SUFFIXES`). The name is split on the first space into given name and surname; the date of birth goes to 8 boxes; the ID or passport number goes to `child_passport_no*` (letters kept).
  - **Spouse, section ו** (`fill_spouse`):
    - names;
    - an 8–9 digit ID → `spouse_employer_deductions` (zero-padded to 9; the field is the spouse ID despite its name); anything else → `spouse_passport_no`;
    - `spouse_dob`;
    - income → `SPOUSE_INCOME_CB`: `none` → `cb_p1_22`; `work` → `cb_p1_23` + `cb_p1_24`; `other` → `cb_p1_23` + `cb_p1_25`.
  - **Worker phone, signing date, signature:** the signature image goes to page 2 in `SIG_RECT`.
- **Scan pages:**
  - **by kind**, when an `extraPages` entry has a `kind` (`id_front`, `id_back`, `sefach`, `passport`, `other`; the signing sends them): the first page of each kind goes on one A4 sheet — the ID card's front and back and the ספח, or the passport and a ספח when scanned — placed by the pictures' shapes (`sheets_b2.layout`); an ID card worker with no ספח gets its box left empty, with a caption saying it is missing; a worker's other pages get one page each. Its words are in the signer's language (The builders, above);
  - **by position**, when no entry has a `kind` (the unsigned form the app stored before N4): the first two share one page, top and bottom halves (normally the ID front and the ספח), and every further page gets its own page;
  - every picture is decoded whole and shrunk to 150 dpi for its box (`shrink_for_embed` — JPEG 82, or PNG when the image has transparency), the signature too (owner, 2026-10-31): the PDF stays small, Pillow is pinned, so the bytes are the same every time, and a damaged picture is found here. A lenient build by position still lets MuPDF show a picture Pillow could not decode, as before; by kind it is left out and counted.
- **Output:**
  - the form is **flattened** (`doc.bake(widgets=True)`, owner 2026-10-27): every field's appearance becomes page content and the fields are removed, so a viewer shows a plain document, never a fillable form with blue boxes (`build_form101_pdf(p, flatten=False)` keeps the fields — only the tests use it, to read the values); files built before keep their fields;
  - the file is saved with `garbage=4, deflate, clean, no_new_id` and the fixed `/ID` (The builders, above), and `NeedAppearances=false`;
  - the file name is `<given> <surname> - <ID or passport number> - <company>.pdf` ([form101-field-map.md](form101-field-map.md) → File name);
  - `build_form101_pdf(p, flatten=True, strict=False, manifest_sha256=None, report=None)` returns `(pdf bytes, file name)`.
- **Warm-up:** `{"ping":true}` gets an immediate answer (`_ping_response`), in every function of `functions/main.py`. The app no longer pings `fill_form_101` (the scan's warm-up, `SCAN_WARM_URLS`, is `ai_read` alone).
- **Self-check:** `{"ping":true,"selftest":true}` to `fill_form_101` answers, with no login, the builder version, the Python and library versions and the hash of each fixed input (`builders/selftest.py`, built once per instance); nothing in it comes from a worker or a firm.

## Storing the result

What a scan saves, uploaded at once; the progress bar runs 20–90 %, combined over every upload.

| What | Action | Stored at |
|---|---|---|
| Each scanned page (the ID card or passport first, then the other pages; not the contract's pages) | `saveScanPages()` (`src/manager/data/pages.ts`): `saveWorkerPage` per page, all at once, each shrunk to a JPEG of at most 2000 px (`pageForStorage`) | Storage `tenants/<t>/workers/<id>/pages/<ms>-<index>-<kind>.jpg` (no URL); listed on the worker as `scanPages` |
| The signature | `saveWorkerSignature`, with the pages | Storage `…/signature/<ms>-signature.png` (no URL); `sigFileId`, `sigSavedAt` |

- **No Form 101 file:** `storage.rules` refuse a browser write under `…/form101/`; only the server writes there (a signed Form 101). The app writes none of `docFileId`, `docUrl`, `docSavedAt`, `docHasSignature`, `docExtraPages`, `docUploadFailed` any more.
- **Pages:** a part that came from Storage unchanged keeps its stored file. Once the new files are up, the replaced ones and the old sidecar are deleted; a failed upload keeps what the worker had ([contracts.md](contracts.md) → Scanned pages).
- **The worker record after a successful save:** `scanPages`, `sigFileId`, `sigSavedAt`, `docType`; `assetsFileId` (the old sidecar) is removed. They go to the worker as the list holds it after each await (`liveWorker()`), not to the object the save started with: a merged save or an HR's live list may replace every worker object meanwhile, and a write onto the replaced object would be lost.
- **Failure:** a toast; the worker keeps what it had, and its notices show what is missing from data (no scan → "document scan", [workers.md](workers.md) → Document status).

Upload mechanics (`uploadWorkerFile`): [app-core.md](app-core.md) and [backend.md](backend.md).

## The migration of the stored unsigned Form 101 (`scripts/migrate/unsigned_docs.py`)

The workers saved before N4 still carry their stored unsigned Form 101 (`docFileId`, `docUrl` and its flags). Until
the migration the app reads them as "has a Form 101" (`hasForm101`) and builds the preview on request for an unsigned
worker — except a file that holds what is stored nowhere else (an unsigned file stored before N4 that holds what is stored nowhere else — no scanned pages and no sidecar, or (no sidecar) `docHasSignature` with no `sigFileId`, or `docExtraPages` above the stored extra pages; `form101KeptInFile` in
`src/manager/logic/workers.ts`, `kept_in_file` in `functions/workerdocs.py` and in the script — one rule, kept equal by
hand): the Workers list's button and Download data show that file as it is, and its statuses (signature, ספח) come
from its `docHasSignature` / `docExtraPages`. The script runs from `migrate-docs.yml` (workflow_dispatch:
`unsigned_docs-dry-run | -apply | -restore | -cleanup`, an optional firm), each write only with the owner's yes, after
every manager device has reloaded:

- **Selected:** a worker with `docFileId` or `docUrl` and no `signedAt` / `signed` / `signedRequestId`. **Never
  touched:** a signed worker; a `docFileId` that is a signing request's `parts.form101.path`; a held file.
  **Skipped and listed:** a file outside the worker's `form101/` folder; a worker whose file holds what is stored
  nowhere else (`kept_in_file`: no `scanPages` and no `assetsFileId`, or — no sidecar — `docHasSignature` with no
  `sigFileId`, or `docExtraPages` above its stored extra pages; its photos or signature may be only inside that PDF —
  extracted first, a separate step).
- **dry-run:** per firm the count, the bytes and the exceptions; writes nothing.
- **apply:** writes `tenants/<t>/migrations/unsignedDoc_<w>` = `{docFileId, docUrl, size, downloadTokens, fields, at}`
  first, then a field update deletes the six fields (a worker on the old sidecar keeps `docHasSignature` and
  `docExtraPages`, its signature and ספח statuses) and sets `docScheme: 2`, and strips
  `firebaseStorageDownloadTokens` from the file (the old links stop at once). The file is kept. Run again, it removes
  the fields a stale whole-document save put back (the record and its token kept); a worker with another file than the
  recorded one is listed, not migrated over its record.
- **restore** (before cleanup): the recorded fields back, `docScheme` removed, the recorded token back on the file (the
  restored `docUrl` works); the record goes.
- **cleanup:** deletes a recorded file only while the worker has no `docFileId` / `docUrl`, has `docScheme: 2`, is not
  signed, and the file is neither held nor a signing's; the record stays with `cleanedAt`.
- Tests: `tests/auth/test_migrate_unsigned_docs.py`.
