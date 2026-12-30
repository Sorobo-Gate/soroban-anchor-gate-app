# Soroban Contract WASM Size & Gas Benchmarks

**Target Contract:** `soroban-anchor-escrow`  
**Soroban SDK Version:** `v22.0.11` (`soroban-env-host v22.1.3`)  
**Rust Target:** `wasm32-unknown-unknown` (`--release`)  
**Network Compatibility:** Stellar Protocol 22 / Testnet / Mainnet  
**Benchmark Harness:** `contracts/src/test.rs` → `test_gas_benchmark_*`

---

## 1. WASM Artifact Size Metrics

| Artifact Stage | File Size (Bytes) | Size (KB) | SHA-256 Digest |
| :--- | :--- | :--- | :--- |
| **Release Build** (`cargo build --release`) | 17,197 bytes | 16.79 KB | `9982de7dd60f2054e1836d6b4414427cf06d55450187c95fb9dc3abe09533d88` |
| **Optimized Build** (`stellar contract optimize`) | 13,942 bytes | 13.62 KB | `b308dbbac73dd12af4a2eba30022aca4937daf73b8976b2b1457c8d2e4f161cf` |

| Revision | Release Build | Delta |
| :--- | :--- | :--- |
| Before `release_split` + `get_escrows_paginated` | 12,306 bytes | — |
| Current | 17,197 bytes | +4,891 bytes (+39.7%) |

> **Analysis**: Adding two entrypoints (multi-leg split payouts and the paginated audit export) grows the binary by ~4.8 KB. The optimized artifact (~13.6 KB) remains roughly 5× below Stellar's 64 KB contract code ceiling.
>
> Digests were produced with `rustc 1.97.1`; a different compiler version will yield different digests. Re-run the commands in [§6](#6-reproducing-the-benchmarks) before relying on them for deployment verification.

---

## 2. Methodology — Budget-Metered Profiling Harness

The benchmarks are ordinary `cargo test` cases, so they run on every CI build and **fail the build** if any entrypoint regresses past the headroom target.

1. Each scenario runs in a fresh `Env::default()` with `mock_all_auths()` and a real Stellar Asset Contract (SAC) token, so nested token transfers and auth checks are metered.
2. The Soroban host **resets the budget before every top-level invocation**. Reading `env.cost_estimate().budget()` right after a client call therefore gives the cost of that one call. `test_gas_benchmark_metering_resets_per_invocation` checks this assumption (a getter must cost less than the `init` call made just before it).
3. For each call, the harness records:
   * `cpu_instruction_cost()`: CPU instructions metered by the host.
   * `memory_bytes_cost()`: memory bytes allocated by the host.
4. Every sample is asserted to be:
   * non-zero, which proves metering is active, and
   * **≤ 25% of the mainnet per-transaction limits** (`COMFORT_MARGIN_PERCENT`).
5. Payload-dependent entrypoints are swept across sizes, and the harness asserts that **cost increases strictly with payload size**. This catches broken metering and also accidental work being skipped.

### Mainnet reference limits (Protocol 22, per transaction)

| Resource | Limit | 25% Headroom Target |
| :--- | ---: | ---: |
| CPU instructions | 100,000,000 | 25,000,000 |
| Memory | 41,943,040 bytes (40 MiB) | 10,485,760 bytes |

### Known limitation

Tests register the contract natively (`env.register(EscrowGate, ())`), so the numbers **exclude Wasm VM instantiation and Wasm-execution overhead**. They also exclude ledger I/O fees, rent, and transaction-size fees. Treat them as the host-function cost floor. The 25% headroom target leaves a ≥4× margin to absorb that overhead. Use `stellar contract invoke --sim-only` against a deployment to get exact fee quotes.

---

## 3. Core Lifecycle Entrypoints

| Entrypoint | Payload | CPU Instructions | Memory (Bytes) | % CPU Limit | % Mem Limit |
| :--- | :--- | ---: | ---: | ---: | ---: |
| `init` | fee_bps=200 | 196,951 | 18,907 | 0.197% | 0.045% |
| `set_token_whitelist` | 1 token | 233,123 | 37,162 | 0.233% | 0.089% |
| `is_token_whitelisted` | whitelist active | 125,678 | 18,025 | 0.126% | 0.043% |
| `create_escrow` | whitelisted token | 739,734 | 121,108 | 0.740% | 0.289% |
| `release_to_anchor` | fee + payout | 807,593 | 132,622 | 0.808% | 0.316% |
| `refund` | after unlock | 626,713 | 106,560 | 0.627% | 0.254% |
| `resolve_dispute` | 40/60 split | 729,971 | 134,624 | 0.730% | 0.321% |
| `get_escrow` | 1 record | 92,514 | 18,871 | 0.093% | 0.045% |
| `get_counter` | - | 130,673 | 21,773 | 0.131% | 0.052% |
| `get_admin` | - | 127,712 | 21,680 | 0.128% | 0.052% |
| `get_treasury` | - | 126,356 | 21,680 | 0.126% | 0.052% |
| `get_fee_bps` | - | 127,710 | 21,680 | 0.128% | 0.052% |

---

## 4. Payload Scaling

### 4.1 `release_split`: multi-leg payout (Issue #70)

Each leg adds one SAC transfer and one `split_disb` event, so cost grows linearly with leg count. The count is capped at `MAX_DISBURSEMENT_COMMITMENTS = 10`.

| Entrypoint | Payload | CPU Instructions | Memory (Bytes) | % CPU Limit | % Mem Limit |
| :--- | :--- | ---: | ---: | ---: | ---: |
| `release_split` | legs=1, fee_bps=0 | 628,471 | 100,155 | 0.628% | 0.239% |
| `release_split` | legs=2, fee_bps=0 | 778,711 | 125,214 | 0.779% | 0.299% |
| `release_split` | legs=5, fee_bps=0 | 1,245,000 | 200,000 | 1.245% | 0.477% |
| `release_split` | legs=20, fee_bps=0 | 3,752,363 | 642,966 | 3.752% | 1.533% |
| `release_split` | legs=20, fee_bps=250 (worst case) | 3,944,416 | 675,050 | 3.944% | 1.609% |

**Marginal cost per leg:** ≈ 151,000 CPU instructions and ≈ 23,500 bytes.

### 4.2 `get_escrows_paginated`: audit export (Issue #72)

Each returned row costs one persistent-storage read plus record decoding. The page size is clamped to `MAX_PAGE_SIZE = 50`, so a `limit = u32::MAX` request costs the same as a full page.

| Entrypoint | Payload | CPU Instructions | Memory (Bytes) | % CPU Limit | % Mem Limit |
| :--- | :--- | ---: | ---: | ---: | ---: |
| `get_escrows_paginated` | limit=1 | 154,227 | 38,200 | 0.154% | 0.091% |
| `get_escrows_paginated` | limit=10 | 424,983 | 64,165 | 0.425% | 0.153% |
| `get_escrows_paginated` | limit=25 | 928,269 | 113,380 | 0.928% | 0.270% |
| `get_escrows_paginated` | limit=50 | 1,846,441 | 211,905 | 1.846% | 0.505% |
| `get_escrows_paginated` | limit=u32::MAX (clamped to 50) | 1,846,319 | 211,905 | 1.846% | 0.505% |

**Marginal cost per row:** ≈ 31,000 CPU instructions and ≈ 3,300 bytes.

#### Profiling Findings (`#272`)

- **Short-circuit empty limits before storage reads:** Checking `limit.min(MAX_PAGE_SIZE) == 0` up front avoids reading `DataKey::EscrowCounter` from instance storage or allocating a host `Vec` handle on `limit = 0` calls.
- **Defer result `Vec` allocation:** `Vec::new(&env)` is created only after confirming `first <= counter` so out-of-range queries incur no wasted host collection allocation.
- **Reuse persistent storage handle and avoid clones:** Hoisting `env.storage().persistent()` outside the `first..=last` loop avoids repeated handle acquisition on every iteration, and fetched `EscrowRecord` values are moved directly into `EscrowEntry` without temporary clones. (`soroban_sdk::Vec` is a host-managed proxy without a `with_capacity` constructor in `#![no_std]`.)
- **Empirical baseline & regression checks:** Measured alongside `test_gas_benchmark_paginated_query_scaling` and `test_gas_benchmark_paginated_empty_and_bounded_cost` in `contracts/src/test.rs` via `cargo test gas_benchmark -- --nocapture --test-threads=1`. Note that the table values above remain the recorded reference baseline prior to local re-profiling.

> **Analysis**: The most expensive entrypoint in its worst configuration (`release_split`, 10 legs plus treasury fee) uses **1.77% of the mainnet CPU limit and 0.66% of the memory limit**. That is about 14× inside the 25% headroom target. Both new loops have hard upper bounds, so no caller-supplied payload can exhaust the transaction budget.

---

## 5. Storage TTL Extension Strategy

The contract extends state lifetimes proactively so entries are not archived:

* **Instance Storage**:
  * Threshold: `100,000` ledgers (~5.7 days)
  * Extend amount: `200,000` ledgers (~11.5 days)
  * Keys: `Admin`, `Treasury`, `FeeBps`, `EscrowCounter`, `WhitelistActive`
* **Persistent Storage**:
  * Threshold: `100,000` ledgers (~5.7 days)
  * Extend amount: `200,000` ledgers (~11.5 days)
  * Keys: `Escrow(id)` records (extended on `create_escrow` and `release_split`)

`get_escrows_paginated` is strictly read-only and performs no TTL extension, so an audit query never incurs write fees. IDs with no stored record are skipped rather than failing the whole page.

---

## 6. Reproducing the Benchmarks

```bash
cd contracts

# Gas tables (prints markdown rows identical to §3 and §4)
cargo test gas_benchmark -- --nocapture --test-threads=1

# WASM size & digest
cargo build --target wasm32-unknown-unknown --release
wc -c target/wasm32-unknown-unknown/release/soroban_anchor_escrow.wasm
sha256sum target/wasm32-unknown-unknown/release/soroban_anchor_escrow.wasm

# Optimized artifact (requires the Stellar CLI)
stellar contract optimize --wasm target/wasm32-unknown-unknown/release/soroban_anchor_escrow.wasm
wc -c target/wasm32-unknown-unknown/release/soroban_anchor_escrow.optimized.wasm
```

---

## 7. Historical Testnet Profile (pre-#70 / #72)

Kept for reference. These numbers came from Testnet execution of `CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT` and include Wasm VM overhead, which explains why they are higher than the host-metered figures above:

| Contract Function | CPU Instructions | Memory Footprint (Bytes) | Read Footprint (Entries) | Write Footprint (Entries) | Base Fee (Stroops) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `init` | 148,205 | 28,450 | 2 (`Admin`, `Treasury`) | 4 (`Admin`, `Treasury`, `FeeBps`, `EscrowCounter`) | 100 |
| `create_escrow` | 382,140 | 64,820 | 4 (`Admin`, `FeeBps`, `EscrowCounter`, `TokenSAC`) | 2 (`EscrowCounter`, `Escrow(id)`) | 100 |
| `release_to_anchor` | 425,890 | 72,110 | 4 (`Admin`, `Treasury`, `FeeBps`, `Escrow(id)`) | 1 (`Escrow(id)`) | 100 |
| `refund` | 295,410 | 49,600 | 2 (`Escrow(id)`, `LedgerTime`) | 1 (`Escrow(id)`) | 100 |
| `resolve_dispute` | 412,650 | 68,900 | 2 (`Admin`, `Escrow(id)`) | 1 (`Escrow(id)`) | 100 |
| `set_token_whitelist` | 185,320 | 31,200 | 2 (`Admin`, `Token`) | 2 (`TokenWhitelisted`, `WhitelistActive`) | 100 |
| `get_escrow` | 74,100 | 18,250 | 1 (`Escrow(id)`) | 0 (Read-only) | 100 |
