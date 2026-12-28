import { Address, Contract, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { parseTokenAmount } from "./crypto";

/**
 * Pure CSV parsing, validation, and Soroban invocation encoding for the
 * enterprise payroll batch escrow flow (`/batch`).
 *
 * The contract entrypoint is `batch_create_escrows(items: Vec<EscrowInitParams>)`
 * and accepts at most {@link BATCH_MAX_ROWS} items atomically. Keeping the
 * parsing/validation/encoding here makes every rule unit-testable without a
 * browser or a live RPC server.
 */

/** Mirrors `MAX_BATCH_SIZE` in `contracts/src/lib.rs`. */
export const BATCH_MAX_ROWS = 20;

/** Maximum accepted CSV upload size in bytes (1 MiB). */
export const MAX_CSV_BYTES = 1_000_000;

/** Required CSV header columns, in any order, matched case-insensitively. */
export const BATCH_CSV_COLUMNS = ["recipient", "amount", "iban", "timeout_days"] as const;
export type BatchCsvColumn = (typeof BATCH_CSV_COLUMNS)[number];

/** Minimum and maximum lock duration accepted by the contract/UI, in whole days. */
export const MIN_TIMEOUT_DAYS = 1;
export const MAX_TIMEOUT_DAYS = 365;

/** Token decimals for SAC assets used by the dashboard (XLM/USDC). */
export const BATCH_TOKEN_DECIMALS = 7;

export interface ParsedBatchRow {
  /** 1-based line number in the source CSV (header is line 1). */
  lineNumber: number;
  recipient: string;
  amount: string;
  iban: string;
  timeoutDays: string;
  /** Structural issue (e.g. wrong column count) detected while parsing. */
  parseError?: string;
}

export interface CsvParseResult {
  rows: ParsedBatchRow[];
  /** Fatal file-level errors (missing/invalid header, no rows, etc.). */
  errors: string[];
}

export interface ValidatedBatchRow extends ParsedBatchRow {
  normalizedIban: string;
  /** Amount in token base units (7 decimals), or null when invalid. */
  baseUnitsAmount: bigint | null;
  /** Lock duration in seconds, or null when invalid. */
  lockDurationSeconds: bigint | null;
  errors: string[];
  valid: boolean;
}

export interface BatchValidationResult {
  rows: ValidatedBatchRow[];
  validRows: ValidatedBatchRow[];
  errorCount: number;
  validCount: number;
  /** File-level problems that block submission regardless of row validity. */
  fileErrors: string[];
  /** True only when at least one valid row exists and nothing is invalid. */
  canSubmit: boolean;
}

export interface BatchEntryInput {
  recipient: string;
  baseUnitsAmount: bigint;
  lockDurationSeconds: bigint;
  /** 64-char hex SHA-256 commitment (32 bytes) of the row's IBAN. */
  profileHashHex: string;
}

/** Splits one CSV record into fields, honouring RFC 4180 double-quote escaping. */
export function splitCsvLine(line: string): { cells: string[]; error?: string } {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      if (current.length === 0) {
        inQuotes = true;
      } else {
        current += char;
      }
    } else if (char === ",") {
      cells.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current);

  if (inQuotes) {
    return { cells, error: "Unterminated quoted field" };
  }
  return { cells };
}

function findHeaderError(headerCells: string[]): string | null {
  const normalized = headerCells.map((cell) => cell.trim().toLowerCase());
  const expected = [...BATCH_CSV_COLUMNS];
  const missing = expected.filter((column) => !normalized.includes(column));
  const unknown = normalized.filter((column) => !(expected as string[]).includes(column));
  const duplicates = normalized.filter((column, index) => normalized.indexOf(column) !== index);

  if (missing.length > 0 || unknown.length > 0 || duplicates.length > 0) {
    const details: string[] = [];
    if (missing.length > 0) details.push(`missing: ${missing.join(", ")}`);
    if (unknown.length > 0) details.push(`unexpected: ${unknown.join(", ")}`);
    if (duplicates.length > 0) details.push(`duplicate: ${[...new Set(duplicates)].join(", ")}`);
    return `CSV header must contain exactly the columns: ${expected.join(",")} (${details.join("; ")}).`;
  }
  return null;
}

/**
 * Parses a CSV string with a `recipient,amount,iban,timeout_days` header.
 * Columns may appear in any order. Blank lines are ignored. Structural row
 * problems are attached to the row so the preview table can flag them.
 */
export function parseBatchCsv(input: string): CsvParseResult {
  const text = input.replace(/^\uFEFF/, "");
  const lines = text.split(/\r\n|\n|\r/);
  const errors: string[] = [];
  const rows: ParsedBatchRow[] = [];

  const nonEmpty: Array<{ lineNumber: number; line: string }> = [];
  lines.forEach((line, index) => {
    if (line.trim() !== "") nonEmpty.push({ lineNumber: index + 1, line });
  });

  if (nonEmpty.length === 0) {
    return { rows, errors: ["CSV file is empty."] };
  }

  const headerParsed = splitCsvLine(nonEmpty[0].line);
  if (headerParsed.error) {
    return { rows, errors: [`Invalid CSV header: ${headerParsed.error}.`] };
  }
  const headerError = findHeaderError(headerParsed.cells);
  if (headerError) {
    return { rows, errors: [headerError] };
  }

  const headerIndex = new Map<string, number>();
  headerParsed.cells.forEach((cell, index) => {
    headerIndex.set(cell.trim().toLowerCase(), index);
  });

  if (nonEmpty.length === 1) {
    return { rows, errors: ["CSV file contains a header but no data rows."] };
  }

  for (const { lineNumber, line } of nonEmpty.slice(1)) {
    const parsed = splitCsvLine(line);
    const valueOf = (column: BatchCsvColumn): string => {
      const index = headerIndex.get(column);
      if (index === undefined) return "";
      return (parsed.cells[index] ?? "").trim();
    };

    const row: ParsedBatchRow = {
      lineNumber,
      recipient: valueOf("recipient"),
      amount: valueOf("amount"),
      iban: valueOf("iban"),
      timeoutDays: valueOf("timeout_days"),
    };

    const columnError =
      parsed.error ??
      (parsed.cells.length !== BATCH_CSV_COLUMNS.length
        ? `Expected ${BATCH_CSV_COLUMNS.length} columns, found ${parsed.cells.length}.`
        : undefined);
    if (columnError) row.parseError = columnError;

    rows.push(row);
  }

  if (rows.length === 0) {
    errors.push("CSV file contains no data rows.");
  }

  return { rows, errors };
}

/** True when the value is a valid Stellar G... public key or C... contract address. */
export function isValidRecipient(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

/** Removes whitespace and upper-cases an IBAN for comparisons and hashing. */
export function normalizeIban(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/**
 * Validates IBAN structure and the ISO 13616 mod-97 checksum.
 * Example: DE89 3704 0044 0532 0130 00.
 */
export function isValidIban(value: string): boolean {
  const iban = normalizeIban(value);
  if (iban.length < 15 || iban.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;

  // Move the country code and check digits to the end, then map letters to numbers.
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else {
      const numeric = code - 55; // A -> 10 ... Z -> 35
      remainder = (remainder * 100 + numeric) % 97;
    }
  }
  return remainder === 1;
}

function validateAmountInput(raw: string): { value: bigint | null; error: string | null } {
  const amount = raw.trim();
  if (amount === "") return { value: null, error: "Amount is required." };
  if (!/^\d+(\.\d+)?$/.test(amount)) {
    return { value: null, error: "Amount must be a positive number." };
  }
  try {
    const parsed = parseTokenAmount(amount, BATCH_TOKEN_DECIMALS);
    if (parsed <= 0n) {
      return { value: null, error: "Amount must be greater than zero." };
    }
    return { value: parsed, error: null };
  } catch (error) {
    return {
      value: null,
      error: error instanceof Error ? error.message : "Invalid amount.",
    };
  }
}

function validateTimeoutInput(raw: string): { value: bigint | null; error: string | null } {
  const daysRaw = raw.trim();
  if (daysRaw === "") return { value: null, error: "Timeout (days) is required." };
  if (!/^\d+$/.test(daysRaw)) {
    return { value: null, error: "Timeout must be a whole number of days." };
  }
  const days = Number(daysRaw);
  if (!Number.isSafeInteger(days) || days < MIN_TIMEOUT_DAYS || days > MAX_TIMEOUT_DAYS) {
    return {
      value: null,
      error: `Timeout must be between ${MIN_TIMEOUT_DAYS} and ${MAX_TIMEOUT_DAYS} days.`,
    };
  }
  return { value: BigInt(days) * 86_400n, error: null };
}

/** Validates every parsed row and enforces the contract batch-size limit. */
export function validateBatchRows(
  rows: ParsedBatchRow[],
  options: { maxRows?: number } = {}
): BatchValidationResult {
  const maxRows = options.maxRows ?? BATCH_MAX_ROWS;
  const fileErrors: string[] = [];

  if (rows.length === 0) {
    fileErrors.push("CSV file contains no data rows.");
  }
  if (rows.length > maxRows) {
    fileErrors.push(
      `Batch contains ${rows.length} rows. The contract accepts at most ${maxRows} escrows per transaction.`
    );
  }

  const validatedRows: ValidatedBatchRow[] = rows.map((row) => {
    const errors: string[] = [];
    if (row.parseError) errors.push(row.parseError);

    const recipient = row.recipient.trim();
    if (recipient === "") {
      errors.push("Recipient address is required.");
    } else if (!isValidRecipient(recipient)) {
      errors.push("Recipient must be a valid Stellar public key (G...) or contract address (C...).");
    }

    const amountResult = validateAmountInput(row.amount);
    if (amountResult.error) errors.push(amountResult.error);

    const normalizedIban = normalizeIban(row.iban);
    if (normalizedIban === "") {
      errors.push("IBAN is required.");
    } else if (!isValidIban(row.iban)) {
      errors.push("IBAN must be a valid account number (ISO 13616 checksum).");
    }

    const timeoutResult = validateTimeoutInput(row.timeoutDays);
    if (timeoutResult.error) errors.push(timeoutResult.error);

    return {
      ...row,
      recipient,
      normalizedIban,
      baseUnitsAmount: amountResult.value,
      lockDurationSeconds: timeoutResult.value,
      errors,
      valid: errors.length === 0,
    };
  });

  const validRows = validatedRows.filter((row) => row.valid);
  const errorCount = validatedRows.reduce((sum, row) => sum + row.errors.length, 0);
  const validCount = validRows.length;

  return {
    rows: validatedRows,
    validRows,
    errorCount,
    validCount,
    fileErrors,
    canSubmit: fileErrors.length === 0 && validCount > 0 && errorCount === 0,
  };
}

/** Convenience helper that parses and validates a CSV string in one call. */
export function parseAndValidateBatchCsv(input: string): {
  parse: CsvParseResult;
  validation: BatchValidationResult;
} {
  const parse = parseBatchCsv(input);
  if (parse.rows.length === 0) {
    return {
      parse,
      validation: {
        rows: [],
        validRows: [],
        errorCount: 0,
        validCount: 0,
        fileErrors: [...parse.errors],
        canSubmit: false,
      },
    };
  }
  const validation = validateBatchRows(parse.rows);
  validation.fileErrors = [...parse.errors, ...validation.fileErrors];
  validation.canSubmit =
    validation.fileErrors.length === 0 && validation.validCount > 0 && validation.errorCount === 0;
  return { parse, validation };
}

/**
 * Encodes one contract `EscrowInitParams` struct as a Soroban `scvMap`.
 * Keys are sorted lexicographically as required by Soroban struct encoding.
 * Optional fields are `scvVoid` (Option::None).
 */
export function buildEscrowInitParamsScVal(
  payer: string,
  token: string,
  entry: BatchEntryInput
): xdr.ScVal {
  if (!isValidRecipient(payer)) {
    throw new Error(`Invalid payer address: "${payer}". Must be a valid Stellar public key.`);
  }
  if (!StrKey.isValidContract(token)) {
    throw new Error(`Invalid token contract address: "${token}". Must be a valid C... contract address.`);
  }
  if (!isValidRecipient(entry.recipient)) {
    throw new Error(`Invalid recipient address: "${entry.recipient}".`);
  }
  if (entry.baseUnitsAmount <= 0n) {
    throw new Error("Escrow amount must be greater than zero.");
  }
  if (entry.lockDurationSeconds <= 0n) {
    throw new Error("Lock duration must be greater than zero.");
  }

  const hashBytes = Buffer.from(entry.profileHashHex, "hex");
  if (hashBytes.length !== 32) {
    throw new Error(
      `Invalid profile hash length: expected 32 bytes (64 hex characters), got ${hashBytes.length}`
    );
  }

  const fields: Array<[string, xdr.ScVal]> = [
    ["payer", new Address(payer).toScVal()],
    ["beneficiary", new Address(entry.recipient).toScVal()],
    ["token", new Address(token).toScVal()],
    ["amount", nativeToScVal(entry.baseUnitsAmount, { type: "i128" })],
    ["profile_hash", xdr.ScVal.scvBytes(hashBytes)],
    ["lock_duration", nativeToScVal(entry.lockDurationSeconds, { type: "u64" })],
    ["cancellation_penalty_bps", nativeToScVal(0, { type: "u32" })],
    ["referrer", xdr.ScVal.scvVoid()],
    ["committed_rate", xdr.ScVal.scvVoid()],
    ["hashlock", xdr.ScVal.scvVoid()],
    ["secondary_beneficiary", xdr.ScVal.scvVoid()],
  ];

  const entries = fields
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }));

  return xdr.ScVal.scvMap(entries);
}

/**
 * Builds the `batch_create_escrows` contract invocation operation for Freighter
 * signing. Throws when the batch is empty, exceeds {@link BATCH_MAX_ROWS}, or
 * contains any invalid entry.
 */
export function buildBatchCreateEscrowsCall(
  contractId: string,
  payer: string,
  token: string,
  entries: BatchEntryInput[]
): xdr.Operation {
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid escrow contract address: "${contractId}".`);
  }
  if (!isValidRecipient(payer)) {
    throw new Error(`Invalid payer address: "${payer}".`);
  }
  if (entries.length === 0) {
    throw new Error("Batch cannot be empty.");
  }
  if (entries.length > BATCH_MAX_ROWS) {
    throw new Error(`Batch cannot exceed ${BATCH_MAX_ROWS} escrows.`);
  }

  const itemScVals = entries.map((entry) => buildEscrowInitParamsScVal(payer, token, entry));
  const contract = new Contract(contractId);
  return contract.call("batch_create_escrows", xdr.ScVal.scvVec(itemScVals));
}
