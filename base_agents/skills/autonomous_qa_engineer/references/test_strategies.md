# Advanced QA & Benchmark Engineering Strategies

This document defines the cross-domain technical methodologies and assertion standards for the `autonomous_qa_engineer` skill[cite: 6].

---

## 1. Universal Test Oracle & Ground Truth Design

A Test Oracle determines whether observed execution matches specification without circular reasoning[cite: 6]. Never assert output against the function under test[cite: 6].

### Oracle Classifications
1. **Analytical / Canonical Oracle**: Ground truth computed via independent closed-form mathematical formulas, RFC specs, or official business rules[cite: 6].
2. **Reference / Parity Baseline**: Comparing newly refactored, optimized, or migrated functions against frozen golden datasets or legacy snapshots (100% bit-for-bit parity required)[cite: 6].
3. **Metamorphic Oracle**: Verifying known input-output relational transformations when exact analytical outputs are hard to pre-calculate (e.g., scaling input series X by k must scale output by k)[cite: 6].

---

## 2. Domain-Specific Assertion Tolerances & Standards

Select the appropriate matrix based on Phase 1 profiling[cite: 5]:

### A. Web, API & Backend Engineering
| Target Dimension | Assertion Standard | Tolerance / Rule | Safe Handling |
| :--- | :--- | :--- | :--- |
| **HTTP Responses** | Exact Status & Schema | `status_code in [200, 201]`[cite: 5, 6] | Validate JSON schema fields; verify strict payload types[cite: 5, 6]. |
| **State / Store Mutation** | Immutability & Isolation | `prev_state !== next_state`[cite: 6] | Verify untouched store slices remain bitwise identical[cite: 1, 5]. |
| **Runtime & Console** | Zero Exception Policy | `error_count == 0`[cite: 6] | Trap uncaught `ReferenceError`, unhandled rejections, and DOM crashes[cite: 1, 5]. |
| **Database Transactions** | Atomicity & Invariants | Rollback on failure[cite: 5] | Ensure zero dangling state or dirty reads across failed API calls[cite: 5]. |
| **Blast Radius Guard** | Zero Neighbor Drift | Signature preserved[cite: 1, 6] | Existing upstream/downstream callers must pass existing test suites[cite: 1, 5]. |

### B. Quantitative Research & Algorithmic Pipelines
| Target Dimension | Assertion Standard | Tolerance / Rule | Safe Handling |
| :--- | :--- | :--- | :--- |
| **Floating Point Math** | Relative / Absolute Tol | `atol = 1e-7`, `rtol = 1e-5`[cite: 6] | Use `math.isclose()` or `np.allclose()`. Never use `==`[cite: 6]. |
| **Financial / Price Units** | Fixed Pip / Decimal Floor | `abs(a - b) <= 0.0001`[cite: 6] | Use exact integer pips or `Decimal` to avoid IEEE-754 precision drift[cite: 6]. |
| **Temporal Integrity** | Strict Anti-Lookahead | `data[t]` never uses `t+1`[cite: 6] | Verify rolling window boundaries; prevent forward data leakage[cite: 6]. |
| **Execution Latency** | Budget Thresholds | P50 < 1 ms, P99 < 10 ms[cite: 6] | Warm up runtime; average over N >= 1,000 iterations[cite: 6]. |
| **Memory Growth** | Zero Unbounded Leaks | Post-GC delta = 0.0 MB[cite: 6] | Profile heap over 10,000 cycles; flag continuous growth[cite: 6]. |

---

## 3. Performance & Big-O Complexity Profiling

Used when testing data processing, loops, or intensive computational backend algorithms[cite: 6]:

### Empirical Complexity Scaling Factor (R)
Run benchmark across doubling input sizes (N = 1,000 -> 2,000 -> 4,000)[cite: 6]:
`Scaling Factor R = Time(2 * N) / Time(N)`[cite: 6]

- **O(1) Constant**: `R ~ 1.0` (Execution time remains flat)[cite: 6].
- **O(N) Linear**: `R ~ 2.0` (Doubling input doubles runtime)[cite: 6].
- **O(N log N) Linearithmic**: `R ~ 2.1 - 2.3` (Standard sorting and tree traversal)[cite: 6].
- **O(N^2) Quadratic**: `R ~ 4.0` (CRITICAL ALERT: Nested iterations over growing datasets)[cite: 6].

---

## 4. Universal Adversarial & Boundary Catalog

Every test matrix must evaluate the following failure surfaces[cite: 6]:

1. **Structural & Payload Extremes**:
   - Empty collections (`[]`, `{}`, `pd.DataFrame()`, empty strings `""`)[cite: 6].
   - Missing, null, `undefined`, or unexpected extra keys in API payloads[cite: 6].
   - Single-element arrays, maximum payload sizes, duplicate elements[cite: 6].
2. **Numeric Extremes**:
   - Zero values (`0`, `0.0`, `-0.0`), negative values where positive are expected[cite: 6].
   - IEEE-754 specials: `NaN`, `+Inf`, `-Inf`, integer overflow limits[cite: 6].
3. **Temporal & Stateful Boundaries**:
   - Cold-start states (iteration 0 with empty historical buffer)[cite: 6].
   - Component unmount/re-mount cycles in UI (React StrictMode double-invocations)[cite: 1, 6].
   - Out-of-order event streams and asynchronous network delays[cite: 6].

---

## 5. Discrepancy Analysis & Remediation Workflow

When Actual Output diverges from Expected Output[cite: 6]:
1. **Isolate First Divergence Point**: Pinpoint the exact line, state slice, or array index where drift begins[cite: 6].
2. **Classify Divergence Cause**:
   - *State Pollution / Blast Radius Leak*: Shared mutable objects altering neighboring components[cite: 6].
   - *Look-Ahead / Boundary Error*: Indexing off-by-one or using unclosed bar data[cite: 6].
   - *Schema Drift*: Mismatched property names or missing null-checks[cite: 6].
3. **Remediation**: Deliver a surgical fix modifying ONLY the declared scope, preserving all existing API signatures and invariants[cite: 1, 6].