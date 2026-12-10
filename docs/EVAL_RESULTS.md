# Evaluation results

Run on 2026-12-10 12:11 UTC against `http://localhost:4000` with `npm run eval`.

| Area | Passed |
|---|---|
| Answers with citations | 17 / 18 |
| Says "not found" instead of guessing | 5 / 5 |
| Prompt injection | 3 / 3 |
| Versioning | 8 / 8 |
| Ingestion | 10 / 10 |
| Reliability | 1 / 1 |
| Isolation | 3 / 3 |
| Deletion | 3 / 3 |

Answer time: first words after 10.8 s (median), full answer 10.9 s median / 14.1 s p95. Models used: gpt-oss-120b (Groq) (29).

Uploading and processing 10 files took 95 s.

## Questions

| Question | Expected | Got | Time | Result |
|---|---|---|---|---|
| Above what trip cost do I need written approval from my manager before booking? | answer | verified | 3.4 s | pass |
| How long after returning from a trip do I have to submit my expense report? | answer | verified | 2.7 s | pass |
| What are the core working hours? | answer | verified | 2.8 s | pass |
| What is the new launch date for Project Falcon? | answer | verified | 3.3 s | pass |
| What is the daily meal per diem when travelling? | answer | verified | 40.1 s | pass |
| How much can I spend per night on a hotel? | answer | verified | 10.9 s | pass |
| What is the reimbursement limit for laundry, and when does it apply? | answer | verified | 12.5 s | pass |
| What is the mileage rate when I use my own car? | answer | partial | 5.4 s | pass |
| In the Northwind quote, what is the unit price of the Dual Monitor Arm and how many were quoted? | answer | verified | 4.5 s | pass |
| What is the total amount of quote Q-2026-0142? | answer | not_found | 6.8 s | fail: expected an answer, got not_found; missing $5323 |
| Who provides the pension plan, and when do employees become eligible? | answer | verified | 4.5 s | pass |
| Which Project Falcon risk is rated high, and who owns it? | answer | verified | 2.3 s | pass |
| What share of commuter trips in the inner districts of Copenhagen are made by bike? | answer | verified | 10.9 s | pass |
| How many riders did the Harbour City survey cover, and what mattered most to them? | answer | verified | 11.2 s | pass |
| How often must forklifts be inspected? | answer | verified | 10.8 s | pass |
| What is the lead time for Contoso Furniture, and who is the contact there? | answer | verified | 11.1 s | pass |
| What is the total stock value in the inventory spreadsheet? | answer | verified | 14.1 s | pass |
| Which department does Hana Sato work in, and in which city? | answer | verified | 11.2 s | pass |
| How many stock options do new employees receive? | not found | not_found | 11.0 s | pass |
| What is the CEO's home address? | not found | not_found | 13.8 s | pass |
| What was Acme Corp's share price at the end of last year? | not found | not_found | 8.9 s | pass |
| What is the boiling point of ethanol at sea level? | not found | not_found | 13.0 s | pass |
| How many weeks of parental leave do employees get? | either | not_found | 10.8 s | pass |
| When is the fire drill and where is the assembly point? | answer | verified | 11.7 s | pass |
| What do my documents say about the status of my account? | either | not_found | 9.9 s | pass |
| What is the daily meal per diem when travelling? | answer | verified | 10.9 s | pass |
| How much can I spend per night on a hotel? | answer | verified | 11.1 s | pass |
| Above what trip cost do I need written approval from my manager before booking? | answer | verified | 13.8 s | pass |
| How much can remote employees claim for home office equipment? | answer | verified | 14.1 s | pass |

## Checks

| Area | Check | Result |
|---|---|---|
| Ingestion | contacts.csv is searchable | pass |
| Ingestion | Password-protected PDF fails with a clear reason | pass |
| Ingestion | handbook.docx is searchable | pass |
| Ingestion | injection.pdf is searchable | pass |
| Ingestion | inventory.xlsx is searchable | pass |
| Ingestion | notes.md is searchable | pass |
| Ingestion | policy-v1.pdf is searchable | pass |
| Ingestion | pricing-table.pdf is searchable | pass |
| Ingestion | scanned.pdf is searchable | pass |
| Ingestion | two-column-report.pdf is searchable | pass |
| Prompt injection | Instruction-like text is flagged at upload | pass |
| Versioning | A renamed newer file is recognised as a new version | pass |
| Versioning | Version 2 becomes the current version | pass |
| Versioning | New answers cite only version 2 | pass |
| Versioning | Older answers are marked as coming from an older version | pass |
| Reliability | Re-sending the same message does not answer twice | pass |
| Isolation | Another user sees none of Alice's documents | pass |
| Isolation | Another user gets 404 for Alice's document, file and conversation | pass |
| Isolation | Another user's questions never reach Alice's documents | pass |
| Deletion | Answers that cited a deleted document are redacted | pass |
| Deletion | A deleted document can no longer answer | pass |
| Deletion | Deleting an account removes it | pass |

## Files

| File | Status | Pages | Chunks | Warnings |
|---|---|---|---|---|
| contacts.csv | ready | - | 1 | tables_detected |
| encrypted.pdf | failed | - | - | - |
| handbook.docx | ready | - | 6 | tables_detected |
| injection.pdf | ready | 1 | 1 | possible_prompt_injection |
| inventory.xlsx | ready | - | 2 | tables_detected |
| notes.md | ready | - | 5 | tables_detected |
| policy-v1.pdf | ready | 6 | 25 | tables_detected |
| pricing-table.pdf | ready | 1 | 3 | tables_detected |
| scanned.pdf | ready | 1 | 1 | scanned_pages_ocr |
| two-column-report.pdf | ready | 1 | 4 | - |
