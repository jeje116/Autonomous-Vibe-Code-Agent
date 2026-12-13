import path from 'node:path';
import { pathToFileURL } from 'node:url';

function fail(name, detail) {
  return { name, ok: false, detail: String(detail) };
}

function pass(name, detail = 'ok') {
  return { name, ok: true, detail: String(detail) };
}

async function main() {
  const targetPathArg = process.argv[2];
  if (!targetPathArg) {
    console.log(JSON.stringify({ contractOk: false, ok: false, reason: 'MISSING_TARGET_MODULE_ARG', tests: [] }));
    process.exitCode = 2;
    return;
  }

  const resolvedTarget = path.resolve(targetPathArg);
  let mod;
  try {
    mod = await import(pathToFileURL(resolvedTarget).href);
  } catch (err) {
    console.log(
      JSON.stringify({
        contractOk: false,
        ok: false,
        reason: `MODULE_IMPORT_FAILED: ${err?.message || err}`,
        tests: [],
      })
    );
    process.exitCode = 2;
    return;
  }

  const missingExports = [];
  if (typeof mod?.calculate !== 'function') missingExports.push('calculate(a, operator, b)');
  if (typeof mod?.createCalculator !== 'function') missingExports.push('createCalculator()');
  if (missingExports.length > 0) {
    console.log(
      JSON.stringify({
        contractOk: false,
        ok: false,
        reason: `CONTRACT_EXPORT_MISSING: ${missingExports.join(', ')}`,
        missingExports,
        tests: [],
      })
    );
    process.exitCode = 2;
    return;
  }

  const tests = [];
  const runCheck = (name, fn) => {
    try {
      const detail = fn();
      tests.push(pass(name, detail));
    } catch (err) {
      tests.push(fail(name, err?.message || err));
    }
  };

  runCheck('op_add', () => {
    const a = mod.calculate(12, '+', 5);
    if (!a?.ok || a.value !== 17) throw new Error(`calculate(12,'+',5) got ${JSON.stringify(a)}`);
    const b = mod.calculate(-4, '+', 9);
    if (!b?.ok || b.value !== 5) throw new Error(`calculate(-4,'+',9) got ${JSON.stringify(b)}`);
    return '12+5=17, -4+9=5';
  });

  runCheck('op_subtract', () => {
    const a = mod.calculate(10, '-', 3);
    if (!a?.ok || a.value !== 7) throw new Error(`calculate(10,'-',3) got ${JSON.stringify(a)}`);
    const b = mod.calculate(3, '-', 10);
    if (!b?.ok || b.value !== -7) throw new Error(`calculate(3,'-',10) got ${JSON.stringify(b)}`);
    return '10-3=7, 3-10=-7';
  });

  runCheck('op_multiply', () => {
    const a = mod.calculate(6, '*', 7);
    if (!a?.ok || a.value !== 42) throw new Error(`calculate(6,'*',7) got ${JSON.stringify(a)}`);
    const b = mod.calculate(2.5, '*', 4);
    if (!b?.ok || b.value !== 10) throw new Error(`calculate(2.5,'*',4) got ${JSON.stringify(b)}`);
    return '6*7=42, 2.5*4=10';
  });

  runCheck('op_divide', () => {
    const a = mod.calculate(9, '/', 2);
    if (!a?.ok || a.value !== 4.5) throw new Error(`calculate(9,'/',2) got ${JSON.stringify(a)}`);
    const b = mod.calculate(-15, '/', 3);
    if (!b?.ok || b.value !== -5) throw new Error(`calculate(-15,'/',3) got ${JSON.stringify(b)}`);
    return '9/2=4.5, -15/3=-5';
  });

  runCheck('op_decimal_precision_and_multi_dot', () => {
    const d = mod.calculate(0.1, '+', 0.2);
    if (!d?.ok || typeof d.value !== 'number' || Math.abs(d.value - 0.3) > 1e-9) {
      throw new Error(`calculate(0.1,'+',0.2) got ${JSON.stringify(d)}`);
    }
    const calc = mod.createCalculator();
    for (const k of ['1', '.', '5', '.', '5', '+', '0', '.', '5', '=']) calc.press(k);
    const st = calc.getState();
    if (st?.error) throw new Error(`Unexpected calculator error on decimal input: ${JSON.stringify(st)}`);
    if (Math.abs(Number(st?.display) - 2.05) > 1e-9) {
      throw new Error(`Expected display ~2.05 for 1.55 (duplicate dot ignored) + 0.5=, got ${JSON.stringify(st)}`);
    }
    return `0.1+0.2=${d.value}, stateDisplay=${st.display}`;
  });

  runCheck('op_division_by_zero_guarded', () => {
    const z = mod.calculate(8, '/', 0);
    if (!z || z.ok !== false || typeof z.error !== 'string' || !z.error.trim()) {
      throw new Error(`calculate(8,'/',0) MUST return {ok:false,error:...}, got ${JSON.stringify(z)}`);
    }
    if (z.value === Infinity || z.value === -Infinity || Number.isNaN(z.value)) {
      throw new Error(`calculate(8,'/',0) leaked Infinity/NaN: ${JSON.stringify(z)}`);
    }
    const calc = mod.createCalculator();
    for (const k of ['8', '/', '0', '=']) calc.press(k);
    const st = calc.getState();
    const disp = String(st?.display ?? '');
    if (/^(?:infinity|-infinity|nan)$/i.test(disp.trim())) {
      throw new Error(`UI state leaked Infinity/NaN on div0: ${JSON.stringify(st)}`);
    }
    if (!st?.error && !/error|nol|zero|tidak|invalid|div/i.test(disp)) {
      throw new Error(`Expected clear div0 error state/message, got ${JSON.stringify(st)}`);
    }
    return `calculateErr="${z.error}", state=${JSON.stringify(st)}`;
  });

  runCheck('op_reset_and_backspace', () => {
    const calc = mod.createCalculator();
    for (const k of ['8', '/', '0', '=']) calc.press(k);
    calc.press('C');
    const afterC = calc.getState();
    if (String(afterC?.display) !== '0' || afterC?.error) {
      throw new Error(`C reset failed: ${JSON.stringify(afterC)}`);
    }
    for (const k of ['2', '+', '3', '=']) calc.press(k);
    const afterRecover = calc.getState();
    if (String(afterRecover?.display) !== '5' || afterRecover?.error) {
      throw new Error(`Post-reset calculation 2+3= failed: ${JSON.stringify(afterRecover)}`);
    }
    calc.press('C');
    for (const k of ['1', '2', 'BACKSPACE']) calc.press(k);
    const afterBksp = calc.getState();
    if (String(afterBksp?.display) !== '1') {
      throw new Error(`BACKSPACE on 12 failed: ${JSON.stringify(afterBksp)}`);
    }
    for (const k of ['9', 'CE']) calc.press(k);
    const afterCe = calc.getState();
    if (String(afterCe?.display) !== '0' || afterCe?.error) {
      throw new Error(`CE clear entry failed: ${JSON.stringify(afterCe)}`);
    }
    return 'C reset, post-error recovery, BACKSPACE, CE verified';
  });

  const passedCount = tests.filter((t) => t.ok).length;
  const allPassed = passedCount === tests.length;
  console.log(
    JSON.stringify({
      contractOk: true,
      ok: allPassed,
      passedCount,
      totalCount: tests.length,
      tests,
    })
  );
  if (!allPassed) process.exitCode = 1;
}

main();
