import { chunkDocument } from '../../../../src/ingest/chunker.js';
import type { ChunkDraft } from '../../../../src/ingest/types.js';
import { doc, heading, paragraph, table } from '../builders.js';

/* A small lease, chunked by the real chunker, shared by the overview tests. */

export const LEASE_TITLE = 'Residential Lease Agreement';

export const LEASE_INTRO =
  'This Residential Lease Agreement is made between Harbour Homes Ltd (the Landlord) and the Tenant named in Schedule 1, and sets out the terms on which the Property is let.';

export const LEASE: ChunkDraft[] = chunkDocument(
  doc([
    heading(1, LEASE_TITLE, 1),
    paragraph(LEASE_INTRO, { page: 1 }),
    heading(2, '1. Definitions', 1),
    paragraph('"Property" means the flat at 12 Quay Street. "Term" means twelve months from the Start Date.', { page: 1 }),
    heading(2, '2. Rent', 2),
    paragraph('The monthly rent is $1,200, due on the first day of each month. A late fee of 5% applies after 10 days.', {
      page: 2,
    }),
    heading(2, '3. Deposit', 2),
    paragraph('The deposit is $2,400 and is returned within 30 days of the end of the tenancy.', { page: 2 }),
    heading(2, 'ARTICLE IV — TERMINATION', 3),
    paragraph('Either party may end the lease by giving 60 days written notice.', { page: 3 }),
    table(['Fee', 'Amount'], [['Late fee', '5%'], ['Key replacement', '$50']], { caption: 'Table 1: Fees', page: 4 }),
  ]),
  { docTitle: LEASE_TITLE },
);
