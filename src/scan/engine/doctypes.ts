// The scanner's engine (docs/scan-plan.md → S9): the document types — the one list of the kinds. DOCTYPES is
// the document type model's output order (readers.ts reads the model's answer by it; tests/scan/engine.test.mjs
// checks it against the lab's). PAGE_KINDS is every kind a page can have in the scanner: the model's, and the
// ones only Haiku or a person gives (a visa — docs/scan.md → Visas; the model learns it in stage 2). Apart from
// src/scan/doctype.ts (which re-exports it) so the engine imports no data layer.
export const DOCTYPES = ['id_front', 'id_back', 'sefach', 'passport', 'contract', 'other'] as const;
/** Every page kind (the chips, Haiku's answers, the training examples), `other` last. */
export const PAGE_KINDS = ['id_front', 'id_back', 'sefach', 'passport', 'visa', 'contract', 'other'] as const;
/** A page's kind (the model gives only DOCTYPES). */
export type Doctype = (typeof PAGE_KINDS)[number];
/** The labels (through tr() where they are shown). */
export const DOCTYPE_LABELS: Record<Doctype, string> = {
  id_front: 'ID card', id_back: 'ID card back', sefach: 'Appendix (ספח)', passport: 'Passport', visa: 'Visa', contract: 'Contract', other: 'Other',
};
