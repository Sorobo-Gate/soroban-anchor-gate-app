"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getAddress,
  getNetworkDetails,
  isConnected,
  requestAccess,
  signTransaction,
} from "@stellar/freighter-api";
import { rpc } from "@stellar/stellar-sdk";
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  ExternalLink,
  FileText,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { DesktopNav, MobileNav, ResponsiveTable } from "@/components/MobileNav";
import { SorobanAnchorLogo } from "@/components/Logo";
import {
  BATCH_MAX_ROWS,
  MAX_CSV_BYTES,
  buildBatchCreateEscrowsCall,
  parseAndValidateBatchCsv,
} from "@/lib/batch";
import { getAppConfig } from "@/lib/config";
import { hashRoutingInfo } from "@/lib/crypto";
import {
  buildInitialTransaction,
  getStellarExpertTxUrl,
  pollTransactionConfirmation,
  simulateAndPrepareTransaction,
  submitSignedTransaction,
  verifyWalletNetwork,
} from "@/lib/transaction";

interface BatchSubmissionResult {
  hash: string;
  ledger: number;
}

function isCsvFile(file: File): boolean {
  if (/\.csv$/i.test(file.name)) return true;
  const type = (file.type || "").toLowerCase();
  return type === "text/csv" || type === "application/vnd.ms-excel" || type === "text/plain";
}

export default function BatchEscrowPage() {
  const config = useMemo(() => getAppConfig(), []);
  const tokens = useMemo(
    () => [
      { label: "Native SAC (XLM)", address: config.nativeSacTokenAddress },
      { label: "USDC SAC", address: "CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT" },
    ],
    [config]
  );

  const [wallet, setWallet] = useState("");
  const [tokenAddress, setTokenAddress] = useState(tokens[0].address);
  const [csvText, setCsvText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [hasFile, setHasFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<BatchSubmissionResult | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const { validation } = useMemo(() => parseAndValidateBatchCsv(csvText), [csvText]);

  useEffect(() => {
    isConnected()
      .then((c) => (c ? getAddress() : null))
      .then((a) => a?.address && setWallet(a.address))
      .catch(() => undefined);
  }, []);

  const connect = async () => {
    try {
      const connected = await isConnected();
      if (!connected) {
        setMessage(
          "Freighter wallet extension not found. Please install Freighter from freighter.app."
        );
        return;
      }
      await requestAccess();
      setWallet((await getAddress()).address);
    } catch (error) {
      setMessage(`Wallet connection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const resetFile = useCallback(() => {
    setCsvText("");
    setFileName(null);
    setHasFile(false);
    setFileError(null);
    setResult(null);
    setMessage(null);
    if (inputRef.current) inputRef.current.value = "";
  }, []);

  const handleFile = useCallback(async (file: File) => {
    setResult(null);
    setMessage(null);

    if (file.size > MAX_CSV_BYTES) {
      setCsvText("");
      setFileName(null);
      setHasFile(false);
      setFileError(`CSV file is too large. Maximum size is ${MAX_CSV_BYTES / 1000} KB.`);
      return;
    }
    if (!isCsvFile(file)) {
      setCsvText("");
      setFileName(null);
      setHasFile(false);
      setFileError("Select a .csv file with columns: recipient,amount,iban,timeout_days.");
      return;
    }

    try {
      const text = await file.text();
      setCsvText(text);
      setFileName(file.name);
      setHasFile(true);
      setFileError(null);
    } catch (error) {
      setCsvText("");
      setFileName(null);
      setHasFile(false);
      setFileError(
        `Could not read the selected file: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, []);

  const onDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void handleFile(file);
  };

  const onDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(true);
  };

  const submitBatch = async () => {
    if (!wallet) {
      setMessage("Connect your Freighter wallet before signing.");
      return;
    }
    if (!validation.canSubmit) {
      setMessage("Resolve all validation errors before submitting the batch.");
      return;
    }

    setBusy(true);
    setResult(null);
    setMessage(null);
    try {
      verifyWalletNetwork(await getNetworkDetails(), config.networkPassphrase);
      setMessage("Hashing IBAN routing commitments into profile hashes…");

      const entries = await Promise.all(
        validation.validRows.map(async (row) => ({
          recipient: row.recipient,
          baseUnitsAmount: row.baseUnitsAmount as bigint,
          lockDurationSeconds: row.lockDurationSeconds as bigint,
          profileHashHex: await hashRoutingInfo(row.normalizedIban),
        }))
      );

      const operation = buildBatchCreateEscrowsCall(
        config.contractId,
        wallet,
        tokenAddress,
        entries
      );

      const server = new rpc.Server(config.rpcUrl);
      const tx = await buildInitialTransaction(
        server,
        wallet,
        operation,
        config.networkPassphrase
      );

      setMessage("Simulating batch transaction…");
      const { preparedTx } = await simulateAndPrepareTransaction(server, tx);

      setMessage("Awaiting signature in Freighter…");
      const signed = await signTransaction(preparedTx.toXDR(), {
        address: wallet,
        networkPassphrase: config.networkPassphrase,
      });
      const signedResult = signed as { signedTxXdr?: string; error?: unknown };
      if (typeof signed !== "string" && signedResult?.error) {
        throw new Error(String(signedResult.error));
      }
      const signedTxXdr = typeof signed === "string" ? signed : signedResult?.signedTxXdr;
      if (!signedTxXdr) {
        throw new Error("Freighter did not return a signed transaction");
      }

      setMessage("Submitting batch transaction…");
      const hash = await submitSignedTransaction(server, signedTxXdr, config.networkPassphrase);
      const confirmation = await pollTransactionConfirmation(server, hash);

      setResult({ hash, ledger: confirmation.ledger });
      setMessage(
        `Batch of ${entries.length} escrows confirmed in ledger ${confirmation.ledger}. Tx ${hash.slice(0, 10)}…`
      );
    } catch (error) {
      setMessage(
        `Batch escrow creation failed: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border/80 bg-card/60 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <MobileNav brand={<SorobanAnchorLogo size={32} />} />
            <SorobanAnchorLogo size={36} showSubtitle={false} />
          </div>
          <DesktopNav />
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="max-w-5xl mx-auto px-4 sm:px-6 py-8 space-y-6 w-full flex-1"
      >
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg bg-primary/10 text-primary border border-primary/20">
                  <Coins className="w-5 h-5" aria-hidden="true" />
                </div>
                <div>
                  <h1 className="text-lg font-semibold leading-none tracking-tight text-foreground">
                    Batch Escrow Creation
                  </h1>
                  <CardDescription>
                    Upload a payroll CSV and create up to {BATCH_MAX_ROWS} escrows in one atomic
                    transaction.
                  </CardDescription>
                </div>
              </div>
              {!wallet && (
                <Button type="button" onClick={connect}>
                  <Wallet className="w-4 h-4 mr-2" aria-hidden="true" />
                  Connect Freighter
                </Button>
              )}
            </div>
          </CardHeader>

          <CardContent className="space-y-6">
            <section className="space-y-2" aria-label="Token selection">
              <span
                id="batch-token-label"
                className="text-xs font-semibold text-muted-foreground uppercase tracking-wider"
              >
                Escrow token
              </span>
              <div role="group" aria-labelledby="batch-token-label" className="flex flex-wrap gap-2">
                {tokens.map((token) => (
                  <button
                    key={token.address}
                    type="button"
                    aria-pressed={tokenAddress === token.address}
                    onClick={() => setTokenAddress(token.address)}
                    className={`flex-1 min-w-32 py-2 px-3 rounded-xl border text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                      tokenAddress === token.address
                        ? "bg-primary/15 border-primary text-primary"
                        : "border-border"
                    }`}
                  >
                    {token.label}
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-2" aria-label="CSV upload">
              <div
                data-testid="batch-dropzone"
                onDrop={onDrop}
                onDragOver={onDragOver}
                onDragLeave={() => setDragActive(false)}
                className={`rounded-2xl border-2 border-dashed p-6 text-center transition-colors ${
                  dragActive
                    ? "border-primary bg-primary/10"
                    : "border-border bg-input/30 hover:border-primary/60"
                }`}
              >
                <FileText className="mx-auto h-8 w-8 text-muted-foreground" aria-hidden="true" />
                <p className="mt-2 text-sm font-medium text-foreground">
                  Drag and drop your CSV file here
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  or choose a file from your computer. Required header:{" "}
                  <code className="font-mono text-foreground">recipient,amount,iban,timeout_days</code>
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <label
                    htmlFor="batch-csv-input"
                    className="inline-flex h-10 cursor-pointer items-center justify-center rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-lg shadow-primary/20 transition-colors hover:bg-primary/90 focus-within:ring-2 focus-within:ring-primary"
                  >
                    Choose CSV file
                  </label>
                  <input
                    ref={inputRef}
                    id="batch-csv-input"
                    data-testid="batch-csv-input"
                    type="file"
                    accept=".csv,text/csv"
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void handleFile(file);
                    }}
                  />
                  {hasFile && (
                    <Button type="button" variant="outline" size="sm" onClick={resetFile}>
                      Clear file
                    </Button>
                  )}
                </div>
                {fileName && (
                  <p className="mt-3 text-xs font-mono text-primary" data-testid="batch-file-name">
                    {fileName}
                  </p>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Maximum {BATCH_MAX_ROWS} rows per batch. Missing or invalid fields are flagged in
                the preview below. Raw IBANs stay in your browser; only a SHA-256 hash is submitted
                onchain.
              </p>
              {fileError && (
                <div
                  role="alert"
                  data-testid="batch-file-error"
                  className="p-3 rounded border border-destructive/20 bg-destructive/10 text-destructive text-xs flex items-start gap-2"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  {fileError}
                </div>
              )}
            </section>

            {hasFile && (
              <section className="space-y-3" aria-label="CSV preview">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Preview</h2>
                    <p className="text-xs text-muted-foreground" data-testid="batch-summary">
                      {validation.validCount} of {validation.rows.length} rows valid
                      {validation.errorCount > 0
                        ? ` · ${validation.errorCount} validation error${validation.errorCount === 1 ? "" : "s"}`
                        : ""}
                    </p>
                  </div>
                </div>

                {validation.fileErrors.length > 0 && (
                  <div
                    role="alert"
                    data-testid="batch-file-errors"
                    className="p-3 rounded border border-destructive/20 bg-destructive/10 text-destructive text-xs space-y-1"
                  >
                    {validation.fileErrors.map((error) => (
                      <p key={error} className="flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        {error}
                      </p>
                    ))}
                  </div>
                )}

                {validation.rows.length > 0 && (
                  <ResponsiveTable
                    label="Batch CSV preview"
                    className="rounded-xl border border-border"
                  >
                    <table className="w-full text-left text-xs" data-testid="batch-preview-table">
                      <thead className="bg-input/50 text-muted-foreground">
                        <tr>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">Line</th>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">Recipient</th>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">Amount</th>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">IBAN</th>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">Timeout (days)</th>
                          <th scope="col" className="px-3 py-2 font-mono uppercase">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {validation.rows.map((row) => (
                          <tr
                            key={row.lineNumber}
                            data-testid={`batch-row-${row.lineNumber}`}
                            className={`border-t border-border/60 ${
                              row.valid ? "" : "bg-destructive/5"
                            }`}
                          >
                            <td className="px-3 py-2 font-mono text-muted-foreground">
                              {row.lineNumber}
                            </td>
                            <td className="px-3 py-2 font-mono break-all">
                              {row.recipient || "—"}
                            </td>
                            <td className="px-3 py-2 font-mono">{row.amount || "—"}</td>
                            <td className="px-3 py-2 font-mono break-all">{row.iban || "—"}</td>
                            <td className="px-3 py-2 font-mono">{row.timeoutDays || "—"}</td>
                            <td className="px-3 py-2">
                              {row.valid ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-primary/20 bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  Valid
                                </span>
                              ) : (
                                <div
                                  data-testid={`batch-row-error-${row.lineNumber}`}
                                  className="space-y-1 text-destructive"
                                >
                                  {row.errors.map((error) => (
                                    <p key={error} className="flex items-start gap-1">
                                      <AlertTriangle
                                        className="w-3 h-3 shrink-0 mt-0.5"
                                        aria-hidden="true"
                                      />
                                      <span>{error}</span>
                                    </p>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ResponsiveTable>
                )}
              </section>
            )}

            <div className="space-y-3">
              <Button
                type="button"
                onClick={submitBatch}
                disabled={busy || !wallet || !tokenAddress || !validation.canSubmit}
                className="w-full"
                data-testid="batch-submit"
              >
                {busy ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 mr-2 animate-spin" aria-hidden="true" />
                    Submitting batch...
                  </>
                ) : (
                  <>
                    <Coins className="w-4 h-4 mr-2" aria-hidden="true" />
                    {wallet ? "Sign and submit batch" : "Connect wallet to submit"}
                  </>
                )}
              </Button>
              {!validation.canSubmit && hasFile && (
                <p className="text-xs text-muted-foreground">
                  Fix the highlighted rows before submitting. Every row in the batch must be valid.
                </p>
              )}
            </div>

            {message && (
              <div
                role="status"
                aria-live="polite"
                data-testid="batch-status"
                className={`p-3 rounded border text-xs flex items-start gap-2 ${
                  result
                    ? "border-primary/20 bg-primary/10 text-primary"
                    : "border-border bg-input/50 text-foreground"
                }`}
              >
                {result ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <RefreshCw
                    className={`w-3.5 h-3.5 shrink-0 ${busy ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                )}
                <span className="break-all">
                  {message}
                  {result && (
                    <a
                      href={getStellarExpertTxUrl(config.networkPassphrase, result.hash)}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-2 inline-flex items-center gap-1 font-mono underline hover:opacity-80"
                    >
                      View transaction
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </a>
                  )}
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
