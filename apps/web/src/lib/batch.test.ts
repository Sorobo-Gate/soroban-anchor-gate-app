import assert from "node:assert";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import BatchEscrowPage from "../app/batch/page";
import {
  BATCH_MAX_ROWS,
  buildBatchCreateEscrowsCall,
  buildEscrowInitParamsScVal,
  isValidIban,
  isValidRecipient,
  normalizeIban,
  parseAndValidateBatchCsv,
  parseBatchCsv,
  splitCsvLine,
  validateBatchRows,
  type BatchEntryInput,
  type ParsedBatchRow,
} from "./batch";

const CONTRACT_ID = "CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT";
const TOKEN_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYER = Keypair.random().publicKey();
const RECIPIENT_ONE = Keypair.random().publicKey();
const RECIPIENT_TWO = Keypair.random().publicKey();
const IBAN_ONE = "DE89370400440532013000";
const IBAN_TWO = "GB29NWBK60161331926819";
const HASH_ONE = "a".repeat(64);
const HASH_TWO = "b".repeat(64);

function validCsv(rows: string[] = [`${RECIPIENT_ONE},125.5,${IBAN_ONE},7`]): string {
  return ["recipient,amount,iban,timeout_days", ...rows].join("\n");
}

function validEntry(overrides: Partial<BatchEntryInput> = {}): BatchEntryInput {
  return {
    recipient: RECIPIENT_ONE,
    baseUnitsAmount: 1_255_000_000n,
    lockDurationSeconds: 7n * 86_400n,
    profileHashHex: HASH_ONE,
    ...overrides,
  };
}

describe("splitCsvLine", () => {
  test("splits plain comma-separated cells", () => {
    assert.deepStrictEqual(splitCsvLine("a,b,c,d").cells, ["a", "b", "c", "d"]);
  });

  test("handles quoted cells, escaped quotes, and commas inside quotes", () => {
    const result = splitCsvLine('"G,ABC","say ""hi""",DE89,7');
    assert.strictEqual(result.error, undefined);
    assert.deepStrictEqual(result.cells, ["G,ABC", 'say "hi"', "DE89", "7"]);
  });

  test("flags an unterminated quoted field", () => {
    const result = splitCsvLine('"unterminated,value');
    assert.match(result.error ?? "", /Unterminated/);
  });
});

describe("parseBatchCsv", () => {
  test("parses header and rows, ignores blank lines, BOM, and CRLF", () => {
    const csv = `\uFEFFrecipient,amount,iban,timeout_days\r\n${RECIPIENT_ONE},100.5,${IBAN_ONE},7\r\n\r\n${RECIPIENT_TWO},25,${IBAN_TWO},30\r\n`;
    const parsed = parseBatchCsv(csv);
    assert.deepStrictEqual(parsed.errors, []);
    assert.strictEqual(parsed.rows.length, 2);
    assert.deepStrictEqual(parsed.rows[0], {
      lineNumber: 2,
      recipient: RECIPIENT_ONE,
      amount: "100.5",
      iban: IBAN_ONE,
      timeoutDays: "7",
    });
    assert.strictEqual(parsed.rows[1].lineNumber, 4);
    assert.strictEqual(parsed.rows[1].recipient, RECIPIENT_TWO);
  });

  test("accepts columns in any order and trims values", () => {
    const csv = `timeout_days,recipient,amount,iban\n 14 , ${RECIPIENT_ONE} , 50 , ${IBAN_ONE} `;
    const parsed = parseBatchCsv(csv);
    assert.deepStrictEqual(parsed.errors, []);
    assert.strictEqual(parsed.rows.length, 1);
    assert.strictEqual(parsed.rows[0].recipient, RECIPIENT_ONE);
    assert.strictEqual(parsed.rows[0].amount, "50");
    assert.strictEqual(parsed.rows[0].iban, IBAN_ONE);
    assert.strictEqual(parsed.rows[0].timeoutDays, "14");
  });

  test("reports empty files and header-only files", () => {
    assert.deepStrictEqual(parseBatchCsv("   \n\n").errors, ["CSV file is empty."]);
    const headerOnly = parseBatchCsv("recipient,amount,iban,timeout_days");
    assert.strictEqual(headerOnly.rows.length, 0);
    assert.match(headerOnly.errors.join(" "), /no data rows/i);
  });

  test("rejects missing, duplicate, or unexpected header columns", () => {
    const missing = parseBatchCsv("recipient,amount,iban\nG,1,DE");
    assert.match(missing.errors[0], /missing: timeout_days/);

    const duplicate = parseBatchCsv("recipient,amount,iban,amount");
    assert.match(duplicate.errors[0], /duplicate: amount/);

    const unknown = parseBatchCsv("recipient,amount,iban,timout_days");
    assert.match(unknown.errors[0], /unexpected: timout_days/);
  });

  test("attaches a parseError for wrong column count and unterminated quotes", () => {
    const csv = `recipient,amount,iban,timeout_days\n${RECIPIENT_ONE},100,${IBAN_ONE}\n"broken,row`;
    const parsed = parseBatchCsv(csv);
    assert.strictEqual(parsed.rows.length, 2);
    assert.match(parsed.rows[0].parseError ?? "", /Expected 4 columns, found 3/);
    assert.match(parsed.rows[1].parseError ?? "", /Unterminated/);
  });
});

describe("IBAN and recipient validation", () => {
  test("normalizes whitespace and case", () => {
    assert.strictEqual(normalizeIban(" de89 3704 0044 0532 0130 00 "), IBAN_ONE);
  });

  test("validates ISO 13616 structure and checksum", () => {
    assert.strictEqual(isValidIban(IBAN_ONE), true);
    assert.strictEqual(isValidIban("gb29 nwbk 6016 1331 9268 19"), true);
    assert.strictEqual(isValidIban("DE00370400440532013000"), false);
    assert.strictEqual(isValidIban("DE89"), false);
    assert.strictEqual(isValidIban(""), false);
    assert.strictEqual(isValidIban("1234567890123456"), false);
  });

  test("accepts Stellar account and contract recipients only", () => {
    assert.strictEqual(isValidRecipient(RECIPIENT_ONE), true);
    assert.strictEqual(isValidRecipient(TOKEN_ID), true);
    assert.strictEqual(isValidRecipient("not-an-address"), false);
    assert.strictEqual(isValidRecipient(""), false);
  });
});

describe("validateBatchRows", () => {
  test("accepts valid rows and computes base units and lock seconds", () => {
    const parsed = parseBatchCsv(
      validCsv([
        `${RECIPIENT_ONE},125.5,${IBAN_ONE},7`,
        `${RECIPIENT_TWO},10,de89 3704 0044 0532 0130 00,365`,
      ])
    );
    const result = validateBatchRows(parsed.rows);
    assert.strictEqual(result.canSubmit, true);
    assert.strictEqual(result.validCount, 2);
    assert.strictEqual(result.errorCount, 0);
    assert.strictEqual(result.validRows[0].baseUnitsAmount, 1_255_000_000n);
    assert.strictEqual(result.validRows[0].lockDurationSeconds, 7n * 86_400n);
    assert.strictEqual(result.validRows[1].normalizedIban, IBAN_ONE);
    assert.strictEqual(result.validRows[1].lockDurationSeconds, 365n * 86_400n);
  });

  test("flags each invalid field with a specific error", () => {
    const parsed = parseBatchCsv(
      validCsv([
        `bad-recipient,0,not-an-iban,0`,
        `${RECIPIENT_ONE},-5,${IBAN_ONE},366`,
        `${RECIPIENT_ONE},abc,${IBAN_ONE},1.5`,
        `${RECIPIENT_ONE},1.12345678,${IBAN_ONE},7`,
        `,10,,7`,
      ])
    );
    const result = validateBatchRows(parsed.rows);
    assert.strictEqual(result.canSubmit, false);
    assert.strictEqual(result.validCount, 0);
    assert.ok(result.errorCount >= 10);

    const first = result.rows[0].errors.join(" | ");
    assert.match(first, /Recipient must be a valid Stellar/);
    assert.match(first, /Amount must be greater than zero/);
    assert.match(first, /IBAN must be a valid/);
    assert.match(first, /Timeout must be between 1 and 365 days/);

    const zero = result.rows[1].errors.join(" | ");
    assert.match(zero, /Amount must be a positive number/);
    assert.match(zero, /Timeout must be between 1 and 365 days/);

    const decimals = result.rows[3].errors.join(" | ");
    assert.match(decimals, /maximum supported decimals/i);

    const empty = result.rows[4].errors.join(" | ");
    assert.match(empty, /Recipient address is required/);
    assert.match(empty, /IBAN is required/);
  });

  test("propagates row parse errors into validation errors", () => {
    const row: ParsedBatchRow = {
      lineNumber: 2,
      recipient: RECIPIENT_ONE,
      amount: "10",
      iban: IBAN_ONE,
      timeoutDays: "7",
      parseError: "Expected 4 columns, found 3.",
    };
    const result = validateBatchRows([row]);
    assert.strictEqual(result.canSubmit, false);
    assert.match(result.rows[0].errors.join(" "), /Expected 4 columns/);
  });

  test("enforces the contract batch-size limit at the boundary", () => {
    const rows: ParsedBatchRow[] = Array.from({ length: BATCH_MAX_ROWS }, (_, index) => ({
      lineNumber: index + 2,
      recipient: RECIPIENT_ONE,
      amount: "10",
      iban: IBAN_ONE,
      timeoutDays: "7",
    }));
    const atLimit = validateBatchRows(rows);
    assert.strictEqual(atLimit.canSubmit, true);
    assert.deepStrictEqual(atLimit.fileErrors, []);

    const overLimit = validateBatchRows([
      ...rows,
      { ...rows[0], lineNumber: BATCH_MAX_ROWS + 2 },
    ]);
    assert.strictEqual(overLimit.canSubmit, false);
    assert.match(overLimit.fileErrors.join(" "), /at most 20 escrows/);
  });

  test("rejects empty batches", () => {
    const result = validateBatchRows([]);
    assert.strictEqual(result.canSubmit, false);
    assert.match(result.fileErrors.join(" "), /no data rows/i);
  });

  test("parseAndValidateBatchCsv combines file-level parse and row errors", () => {
    const good = parseAndValidateBatchCsv(validCsv());
    assert.strictEqual(good.validation.canSubmit, true);
    assert.strictEqual(good.validation.validRows.length, 1);

    const badHeader = parseAndValidateBatchCsv("wrong,header\n1,2");
    assert.strictEqual(badHeader.validation.canSubmit, false);
    assert.match(badHeader.validation.fileErrors.join(" "), /CSV header must contain/);

    const oneBadRow = parseAndValidateBatchCsv(
      validCsv([`${RECIPIENT_ONE},100,${IBAN_ONE},7`, `bad,0,${IBAN_ONE},0`])
    );
    assert.strictEqual(oneBadRow.validation.canSubmit, false);
    assert.strictEqual(oneBadRow.validation.validCount, 1);
    assert.ok(oneBadRow.validation.errorCount > 0);
  });
});

describe("Soroban batch invocation encoding", () => {
  test("encodes EscrowInitParams with sorted keys and void optionals", () => {
    const scVal = buildEscrowInitParamsScVal(PAYER, TOKEN_ID, validEntry());
    assert.strictEqual(scVal.type, "scvMap");
    const entries = scVal.map ?? [];
    const keys = entries.map((entry) => scValToNative(entry.key) as string);
    assert.deepStrictEqual(keys, [
      "amount",
      "beneficiary",
      "cancellation_penalty_bps",
      "committed_rate",
      "hashlock",
      "lock_duration",
      "payer",
      "profile_hash",
      "referrer",
      "secondary_beneficiary",
      "token",
    ]);

    const byKey = new Map(entries.map((entry) => [scValToNative(entry.key) as string, entry.val]));
    assert.strictEqual(byKey.get("payer")?.type, "scvAddress");
    assert.strictEqual(byKey.get("beneficiary")?.type, "scvAddress");
    assert.strictEqual(byKey.get("token")?.type, "scvAddress");
    assert.strictEqual(byKey.get("amount")?.type, "scvI128");
    assert.strictEqual(byKey.get("profile_hash")?.type, "scvBytes");
    const hashNative = scValToNative(byKey.get("profile_hash") as xdr.ScVal) as Uint8Array;
    assert.strictEqual(hashNative.length, 32);
    assert.strictEqual(byKey.get("lock_duration")?.type, "scvU64");
    assert.strictEqual(byKey.get("cancellation_penalty_bps")?.type, "scvU32");
    assert.strictEqual(scValToNative(byKey.get("cancellation_penalty_bps") as xdr.ScVal), 0);
    assert.strictEqual(byKey.get("committed_rate")?.type, "scvVoid");
    assert.strictEqual(byKey.get("hashlock")?.type, "scvVoid");
    assert.strictEqual(byKey.get("referrer")?.type, "scvVoid");
    assert.strictEqual(byKey.get("secondary_beneficiary")?.type, "scvVoid");
  });

  test("rejects invalid input while encoding an item", () => {
    assert.throws(() => buildEscrowInitParamsScVal("bad", TOKEN_ID, validEntry()), /Invalid payer/);
    assert.throws(
      () => buildEscrowInitParamsScVal(PAYER, PAYER, validEntry()),
      /Invalid token contract/
    );
    assert.throws(
      () => buildEscrowInitParamsScVal(PAYER, TOKEN_ID, validEntry({ recipient: "bad" })),
      /Invalid recipient/
    );
    assert.throws(
      () => buildEscrowInitParamsScVal(PAYER, TOKEN_ID, validEntry({ baseUnitsAmount: 0n })),
      /greater than zero/
    );
    assert.throws(
      () => buildEscrowInitParamsScVal(PAYER, TOKEN_ID, validEntry({ lockDurationSeconds: 0n })),
      /Lock duration must be greater than zero/
    );
    assert.throws(
      () => buildEscrowInitParamsScVal(PAYER, TOKEN_ID, validEntry({ profileHashHex: "deadbeef" })),
      /Invalid profile hash length/
    );
  });

  test("builds a batch_create_escrows invokeHostFunction operation", () => {
    const op = buildBatchCreateEscrowsCall(CONTRACT_ID, PAYER, TOKEN_ID, [
      validEntry(),
      validEntry({ recipient: RECIPIENT_TWO, profileHashHex: HASH_TWO }),
    ]);
    assert.strictEqual(op.body.type, "invokeHostFunction");
    assert.ok(op.toXDR().length > 0);
  });

  test("rejects invalid contract, payer, and batch sizes", () => {
    assert.throws(
      () => buildBatchCreateEscrowsCall("bad", PAYER, TOKEN_ID, [validEntry()]),
      /Invalid escrow contract/
    );
    assert.throws(
      () => buildBatchCreateEscrowsCall(CONTRACT_ID, "bad", TOKEN_ID, [validEntry()]),
      /Invalid payer/
    );
    assert.throws(
      () => buildBatchCreateEscrowsCall(CONTRACT_ID, PAYER, TOKEN_ID, []),
      /Batch cannot be empty/
    );
    const tooMany = Array.from({ length: BATCH_MAX_ROWS + 1 }, () => validEntry());
    assert.throws(
      () => buildBatchCreateEscrowsCall(CONTRACT_ID, PAYER, TOKEN_ID, tooMany),
      /cannot exceed 20 escrows/
    );
  });
});

describe("/batch page rendering", () => {
  test("renders heading, CSV dropzone, format hint, and connect button", () => {
    const html = renderToStaticMarkup(React.createElement(BatchEscrowPage));
    assert.ok(html.includes("Batch Escrow Creation"));
    assert.ok(html.includes("Connect Freighter"));
    assert.ok(html.includes('data-testid="batch-dropzone"'));
    assert.ok(html.includes('data-testid="batch-csv-input"'));
    assert.ok(html.includes("Choose CSV file"));
    assert.ok(html.includes("recipient,amount,iban,timeout_days"));
    assert.ok(html.includes("Native SAC (XLM)"));
    assert.ok(html.includes("USDC SAC"));
    const submitButton = html.match(/<button[^>]*data-testid="batch-submit"[^>]*>/)?.[0] ?? "";
    assert.ok(submitButton.length > 0, "missing batch submit button");
    assert.ok(submitButton.includes("disabled"));
  });

  test("does not render the preview table before a file is selected", () => {
    const html = renderToStaticMarkup(React.createElement(BatchEscrowPage));
    assert.ok(!html.includes('data-testid="batch-preview-table"'));
    assert.ok(!html.includes('data-testid="batch-status"'));
  });
});
