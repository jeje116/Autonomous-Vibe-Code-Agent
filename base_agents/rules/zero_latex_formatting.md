# Strict Zero LaTeX Syntax Rule

> [!CRITICAL]
> **ABSOLUTE PROHIBITION OF LATEX SYNTAX**
> Never use LaTeX math delimiters or formatting commands in ANY response, chat message, code comment, markdown document, or report.

### Forbidden Elements:
- Do NOT use `$...$` or `$$...$$`
- Do NOT use `\text{...}`
- Do NOT use `\times`, `\cdot`, `\div`
- Do NOT use `\frac{...}{...}`
- Do NOT use `\mathbf{...}`, `\mathbf`, `\bold`
- Do NOT use `\dots`, `\ldots`
- Do NOT use `\ge`, `\le`, `\pm`

### Mandatory Clean Format:
Always use clean plain text with standard programming arithmetic operators:
- Multiplication: `*`
- Division: `/`
- Addition / Subtraction: `+` / `-`
- Greater than or equal: `>=`
- Less than or equal: `<=`
- Code blocks: Use ` ```text ` or standard monospace inline backticks.

### Example:
**Correct:**
```text
tp_price = entry_price - (sl_pips * 0.10 * rr_ratio) - 0.10
tp_price = 4639.90 - (27.8 * 0.10 * 1.0) - 0.10
tp_price = 4639.90 - 2.78 - 0.10 = 4637.02
```
