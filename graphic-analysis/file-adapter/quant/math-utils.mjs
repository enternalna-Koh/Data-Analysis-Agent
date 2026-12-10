/** Pure deterministic quantitative math & convex optimization primitives (no Math.random). */

export function mulberry32(seed = 20261210) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function round(value, digits = 6) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  const scaled = Math.round((value + Number.EPSILON * Math.sign(value)) * factor) / factor;
  return Object.is(scaled, -0) ? 0 : scaled;
}

export function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function mean(values) {
  let sum = 0, count = 0;
  for (const v of values) {
    if (Number.isFinite(v)) { sum += v; count++; }
  }
  return count > 0 ? sum / count : null;
}

export function std(values, ddof = 1) {
  const m = mean(values);
  if (m === null) return null;
  let sq = 0, count = 0;
  for (const v of values) {
    if (Number.isFinite(v)) { const d = v - m; sq += d * d; count++; }
  }
  if (count <= ddof) return null;
  return Math.sqrt(sq / (count - ddof));
}

export function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function median(values) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  return quantileSorted(finite, 0.5);
}

export function mad(values) {
  const med = median(values);
  if (med === null) return null;
  const deviations = values.filter(Number.isFinite).map(v => Math.abs(v - med)).sort((a, b) => a - b);
  return quantileSorted(deviations, 0.5);
}

export function winsorizeMad(values, multiplier = 5) {
  if (!multiplier || multiplier <= 0) return values.slice();
  const med = median(values);
  const m = mad(values);
  if (med === null || m === null || m === 0) return values.slice();
  const scale = 1.4826 * m;
  const lo = med - multiplier * scale;
  const hi = med + multiplier * scale;
  return values.map(v => (Number.isFinite(v) ? clamp(v, lo, hi) : null));
}

export function averageRanks(values) {
  const n = values.length;
  const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v || a.idx - b.idx);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1].v === indexed[i].v) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k].idx] = avg;
    i = j + 1;
  }
  return ranks;
}

export function pearson(x, y) {
  const xs = [], ys = [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (Number.isFinite(x[i]) && Number.isFinite(y[i])) { xs.push(x[i]); ys.push(y[i]); }
  }
  const n = xs.length;
  if (n < 3) return null;
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 1e-15 ? clamp(num / denom, -1, 1) : null;
}

export function spearman(x, y) {
  const xs = [], ys = [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (Number.isFinite(x[i]) && Number.isFinite(y[i])) { xs.push(x[i]); ys.push(y[i]); }
  }
  if (xs.length < 3) return null;
  return pearson(averageRanks(xs), averageRanks(ys));
}

export function tStatOneSample(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length < 3) return null;
  const m = mean(finite), s = std(finite, 1);
  if (!s || s < 1e-15) return null;
  return m / (s / Math.sqrt(finite.length));
}

export function olsSlope(values) {
  const pts = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) pts.push([i, values[i]]);
  }
  const n = pts.length;
  if (n < 3) return null;
  let sx = 0, sy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; }
  const mx = sx / n, my = sy / n;
  let sxy = 0, sxx = 0;
  for (const [x, y] of pts) { const dx = x - mx; sxy += dx * (y - my); sxx += dx * dx; }
  return sxx > 0 ? sxy / sxx : 0;
}

/** Compute positive loss quantiles: VaR >= 0, CVaR >= VaR >= 0. */
export function computeTailLosses(returns) {
  const finite = returns.filter(Number.isFinite).sort((a, b) => a - b);
  if (finite.length < 5) return { var95: null, cvar95: null, var99: null, cvar99: null };
  const calc = alpha => {
    const q = quantileSorted(finite, 1 - alpha);
    const tail = finite.filter(r => r <= q);
    const es = tail.length ? mean(tail) : q;
    const varLoss = Math.max(0, -q);
    const cvarLoss = Math.max(varLoss, -es);
    return { varLoss, cvarLoss };
  };
  const r95 = calc(0.95), r99 = calc(0.99);
  const var99 = Math.max(r95.varLoss, r99.varLoss);
  const cvar99 = Math.max(var99, r95.cvarLoss, r99.cvarLoss);
  return { var95: r95.varLoss, cvar95: r95.cvarLoss, var99, cvar99 };
}

export function computePerformanceMetrics(returns, { annualizationFactor = 252, riskFreeRate = 0.02, benchmarkReturns = null } = {}) {
  const n = returns.length;
  if (n === 0) {
    return {
      periods: 0, totalReturn: 0, cagr: null, annVol: null, sharpe: null, sortino: null, calmar: null,
      maxDrawdown: 0, maxDrawdownDuration: 0, winRate: null, profitFactor: null,
      var95: null, cvar95: null, var99: null, cvar99: null,
      equityCurve: [], drawdownCurve: [], benchmark: null,
    };
  }
  const equityCurve = new Array(n);
  const drawdownCurve = new Array(n);
  let eq = 1.0, peak = 1.0, maxDd = 0, ddDur = 0, maxDdDur = 0;
  let wins = 0, activeBars = 0, grossGain = 0, grossLoss = 0;
  for (let i = 0; i < n; i++) {
    const r = Number.isFinite(returns[i]) ? returns[i] : 0;
    eq = Math.max(0, eq * (1 + r));
    equityCurve[i] = eq;
    if (eq >= peak) { peak = eq; ddDur = 0; }
    else { ddDur++; if (ddDur > maxDdDur) maxDdDur = ddDur; }
    const dd = peak > 0 ? Math.max(0, 1 - eq / peak) : 1;
    drawdownCurve[i] = dd;
    if (dd > maxDd) maxDd = dd;
    if (Math.abs(r) > 1e-12) {
      activeBars++;
      if (r > 0) { wins++; grossGain += r; }
      else { grossLoss += -r; }
    }
  }
  const totalReturn = eq - 1;
  const years = n / annualizationFactor;
  const cagr = years > 0 && eq > 0 ? Math.pow(eq, 1 / years) - 1 : (eq === 0 ? -1 : null);
  const rfPerPeriod = riskFreeRate / annualizationFactor;
  const excess = returns.map(r => (Number.isFinite(r) ? r : 0) - rfPerPeriod);
  const avgExcess = mean(excess);
  const volPeriod = std(returns, 1);
  const annVol = volPeriod !== null ? volPeriod * Math.sqrt(annualizationFactor) : null;
  const sharpe = volPeriod !== null && volPeriod > 1e-12 ? (avgExcess / volPeriod) * Math.sqrt(annualizationFactor) : null;
  const downsideSq = excess.reduce((s, r) => s + (r < 0 ? r * r : 0), 0) / n;
  const downsideDev = Math.sqrt(downsideSq);
  const sortino = downsideDev > 1e-12 ? (avgExcess / downsideDev) * Math.sqrt(annualizationFactor) : null;
  const calmar = cagr !== null && maxDd > 1e-12 ? cagr / maxDd : null;
  const winRate = activeBars > 0 ? wins / activeBars : null;
  const profitFactor = grossLoss > 1e-12 ? grossGain / grossLoss : (grossGain > 0 ? null : 0);
  const tail = computeTailLosses(returns);

  let benchmark = null;
  if (Array.isArray(benchmarkReturns) && benchmarkReturns.length === n) {
    let bEq = 1.0;
    const activeRet = new Array(n);
    for (let i = 0; i < n; i++) {
      const br = Number.isFinite(benchmarkReturns[i]) ? benchmarkReturns[i] : 0;
      const sr = Number.isFinite(returns[i]) ? returns[i] : 0;
      bEq = Math.max(0, bEq * (1 + br));
      activeRet[i] = sr - br;
    }
    const tePeriod = std(activeRet, 1);
    const trackingError = tePeriod !== null ? tePeriod * Math.sqrt(annualizationFactor) : null;
    const infoRatio = tePeriod !== null && tePeriod > 1e-12 ? (mean(activeRet) / tePeriod) * Math.sqrt(annualizationFactor) : null;
    const bVar = (() => { const s = std(benchmarkReturns, 1); return s !== null ? s * s : null; })();
    const bMean = mean(benchmarkReturns), sMean = mean(returns);
    let covSB = 0;
    for (let i = 0; i < n; i++) covSB += (returns[i] - sMean) * (benchmarkReturns[i] - bMean);
    covSB /= Math.max(1, n - 1);
    const beta = bVar && bVar > 1e-15 ? covSB / bVar : null;
    const bCagr = years > 0 && bEq > 0 ? Math.pow(bEq, 1 / years) - 1 : null;
    const alphaAnn = cagr !== null && bCagr !== null && beta !== null ? (cagr - riskFreeRate) - beta * (bCagr - riskFreeRate) : null;
    benchmark = {
      benchmarkTotalReturn: round(bEq - 1, 6),
      benchmarkCagr: round(bCagr, 6),
      excessTotalReturn: round(totalReturn - (bEq - 1), 6),
      trackingError: round(trackingError, 6),
      informationRatio: round(infoRatio, 6),
      beta: round(beta, 6),
      alphaAnn: round(alphaAnn, 6),
    };
  }

  return {
    periods: n,
    totalReturn: round(totalReturn, 6),
    cagr: round(cagr, 6),
    annVol: round(annVol, 6),
    sharpe: round(sharpe, 6),
    sortino: round(sortino, 6),
    calmar: round(calmar, 6),
    maxDrawdown: round(maxDd, 6),
    maxDrawdownDuration: maxDdDur,
    winRate: round(winRate, 6),
    profitFactor: round(profitFactor, 6),
    var95: round(tail.var95, 6),
    cvar95: round(tail.cvar95, 6),
    var99: round(tail.var99, 6),
    cvar99: round(tail.cvar99, 6),
    equityCurve,
    drawdownCurve,
    benchmark,
  };
}

/** Sample covariance matrix for T x N return observations. */
export function sampleCovariance(matrix) {
  const T = matrix.length;
  const N = matrix[0]?.length ?? 0;
  const means = new Array(N).fill(0);
  for (let t = 0; t < T; t++) for (let j = 0; j < N; j++) means[j] += matrix[t][j];
  for (let j = 0; j < N; j++) means[j] /= Math.max(1, T);
  const cov = Array.from({ length: N }, () => new Array(N).fill(0));
  const denom = Math.max(1, T - 1);
  for (let t = 0; t < T; t++) {
    for (let i = 0; i < N; i++) {
      const di = matrix[t][i] - means[i];
      for (let j = i; j < N; j++) cov[i][j] += di * (matrix[t][j] - means[j]);
    }
  }
  for (let i = 0; i < N; i++) {
    for (let j = i; j < N; j++) {
      cov[i][j] /= denom;
      cov[j][i] = cov[i][j];
    }
  }
  return { means, cov };
}

/** Deterministic Ledoit-Wolf shrinkage toward scaled identity matrix mu*I. */
export function ledoitWolfCovariance(matrix, { useShrinkage = true } = {}) {
  const T = matrix.length;
  const N = matrix[0]?.length ?? 0;
  const { means, cov: sample } = sampleCovariance(matrix);
  const ridge = 1e-10;
  if (!useShrinkage || T < 3 || N < 2) {
    const out = sample.map((row, i) => row.map((v, j) => v + (i === j ? ridge : 0)));
    return { means, cov: out, shrinkageIntensity: 0 };
  }
  // Use 1/T MLE covariance for Ledoit-Wolf shrinkage intensity calculation.
  const S = sample.map(row => row.map(v => v * ((T - 1) / T)));
  let trace = 0;
  for (let i = 0; i < N; i++) trace += S[i][i];
  const mu = trace / N;
  let d2 = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const target = i === j ? mu : 0;
      const diff = S[i][j] - target;
      d2 += diff * diff;
    }
  }
  let b2Sum = 0;
  for (let t = 0; t < T; t++) {
    let fNorm2 = 0;
    for (let i = 0; i < N; i++) {
      const di = matrix[t][i] - means[i];
      for (let j = 0; j < N; j++) {
        const diff = di * (matrix[t][j] - means[j]) - S[i][j];
        fNorm2 += diff * diff;
      }
    }
    b2Sum += fNorm2;
  }
  const b2 = Math.min(d2, b2Sum / (T * T));
  const delta = d2 > 1e-18 ? clamp(b2 / d2, 0, 1) : 1;
  const cov = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (_, j) => {
      const target = i === j ? mu : 0;
      return (1 - delta) * sample[i][j] + delta * target + (i === j ? ridge : 0);
    })
  );
  return { means, cov, shrinkageIntensity: round(delta, 6) };
}

export function correlationMatrix(matrix) {
  const N = matrix[0]?.length ?? 0;
  const cols = Array.from({ length: N }, (_, j) => matrix.map(row => row[j]));
  const corr = Array.from({ length: N }, () => new Array(N).fill(null));
  for (let i = 0; i < N; i++) {
    corr[i][i] = 1;
    for (let j = i + 1; j < N; j++) {
      const c = pearson(cols[i], cols[j]);
      corr[i][j] = c;
      corr[j][i] = c;
    }
  }
  return corr;
}

export function averageOffDiagonal(matrix) {
  const N = matrix.length;
  let sum = 0, count = 0;
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      if (Number.isFinite(matrix[i][j])) { sum += matrix[i][j]; count++; }
    }
  }
  return count > 0 ? sum / count : null;
}

export function matVec(cov, w) {
  const N = w.length;
  const out = new Array(N).fill(0);
  for (let i = 0; i < N; i++) {
    let s = 0;
    const row = cov[i];
    for (let j = 0; j < N; j++) s += row[j] * w[j];
    out[i] = s;
  }
  return out;
}

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function portfolioVariance(w, cov) {
  return Math.max(0, dot(w, matVec(cov, w)));
}

export function riskContributions(w, cov) {
  const sw = matVec(cov, w);
  const variance = Math.max(0, dot(w, sw));
  const sigma = Math.sqrt(variance);
  if (sigma <= 1e-15) return w.map(() => 1 / Math.max(1, w.length));
  return w.map((wi, i) => (wi * sw[i]) / variance);
}

/** Exact deterministic Euclidean projection onto {w : sum(w) = 1, minW <= w_i <= maxW}. */
export function projectCappedSimplex(v, minW = 0, maxW = 1) {
  const n = v.length;
  if (n === 0) return [];
  if (n * minW >= 1 - 1e-12) return new Array(n).fill(1 / n);
  if (n * maxW <= 1 + 1e-12) return new Array(n).fill(1 / n);
  let lo = Math.min(...v) - maxW - 1;
  let hi = Math.max(...v) - minW + 1;
  for (let iter = 0; iter < 100; iter++) {
    const mid = 0.5 * (lo + hi);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += clamp(v[i] - mid, minW, maxW);
    if (sum > 1) lo = mid; else hi = mid;
    if (hi - lo < 1e-14) break;
  }
  const tau = 0.5 * (lo + hi);
  const w = v.map(vi => clamp(vi - tau, minW, maxW));
  const total = w.reduce((a, b) => a + b, 0);
  if (Math.abs(total - 1) > 1e-12) {
    // Final tie-safe micro-adjustment on interior coordinates.
    let rem = 1 - total;
    for (let i = 0; i < n && Math.abs(rem) > 1e-14; i++) {
      const cap = rem > 0 ? maxW - w[i] : w[i] - minW;
      const step = Math.sign(rem) * Math.min(Math.abs(rem), cap);
      w[i] += step;
      rem -= step;
    }
  }
  return w;
}

function estimateTopEigenvalue(cov) {
  const n = cov.length;
  let v = new Array(n).fill(1 / Math.sqrt(n));
  let eig = 1;
  for (let iter = 0; iter < 40; iter++) {
    const av = matVec(cov, v);
    const norm = Math.sqrt(dot(av, av));
    if (norm <= 1e-18) return 1e-8;
    v = av.map(x => x / norm);
    eig = dot(v, matVec(cov, v));
  }
  return Math.max(eig, 1e-10);
}

/** Deterministic box-constrained Minimum Variance solver (FISTA + capped simplex). */
export function solveMinVariance(cov, minW = 0, maxW = 1) {
  const n = cov.length;
  const L = estimateTopEigenvalue(cov) * 1.05;
  const step = 1 / L;
  let w = projectCappedSimplex(new Array(n).fill(1 / n), minW, maxW);
  let y = w.slice();
  let t = 1;
  for (let iter = 0; iter < 600; iter++) {
    const grad = matVec(cov, y);
    const next = projectCappedSimplex(y.map((yi, i) => yi - step * grad[i]), minW, maxW);
    const tNext = 0.5 * (1 + Math.sqrt(1 + 4 * t * t));
    const beta = (t - 1) / tNext;
    let diff = 0;
    for (let i = 0; i < n; i++) {
      diff = Math.max(diff, Math.abs(next[i] - w[i]));
      y[i] = next[i] + beta * (next[i] - w[i]);
    }
    w = next;
    t = tNext;
    if (diff < 1e-11) break;
  }
  return w;
}

/** Deterministic Spinu / Cyclical Coordinate Descent Risk Parity with box-constraint fallback. */
export function solveRiskParity(cov, minW = 0, maxW = 1) {
  const n = cov.length;
  const targetBudget = 1 / n;
  // Unconstrained exact convex formulation: min 0.5*x'Σx - sum(b_i * ln(x_i)), x > 0
  let x = Array.from({ length: n }, (_, i) => 1 / Math.sqrt(Math.max(cov[i][i], 1e-10)));
  for (let iter = 0; iter < 400; iter++) {
    let maxDelta = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(cov[i][i], 1e-12);
      let b = 0;
      const row = cov[i];
      for (let j = 0; j < n; j++) if (j !== i) b += row[j] * x[j];
      const next = (-b + Math.sqrt(b * b + 4 * a * targetBudget)) / (2 * a);
      maxDelta = Math.max(maxDelta, Math.abs(next - x[i]));
      x[i] = Math.max(next, 1e-12);
    }
    if (maxDelta < 1e-12) break;
  }
  const sumX = x.reduce((s, v) => s + v, 0);
  const unconstrained = x.map(v => v / sumX);
  const withinBounds = unconstrained.every(wi => wi >= minW - 1e-9 && wi <= maxW + 1e-9);
  if (withinBounds) return projectCappedSimplex(unconstrained, minW, maxW);

  // Box-constrained fallback: deterministic projected gradient on sum_i (RC_i - 1/N)^2.
  let w = projectCappedSimplex(unconstrained, minW, maxW);
  const rcObj = candidate => {
    const rc = riskContributions(candidate, cov);
    return rc.reduce((s, r) => s + (r - targetBudget) ** 2, 0);
  };
  let bestVal = rcObj(w);
  let lr = 0.25;
  const eps = 1e-6;
  for (let iter = 0; iter < 250; iter++) {
    const grad = new Array(n);
    for (let i = 0; i < n; i++) {
      const wp = w.slice(), wm = w.slice();
      wp[i] += eps; wm[i] = Math.max(0, wm[i] - eps);
      grad[i] = (rcObj(wp) - rcObj(wm)) / (wp[i] - wm[i] || eps);
    }
    let improved = false;
    for (let ls = 0; ls < 12; ls++) {
      const cand = projectCappedSimplex(w.map((wi, i) => wi - lr * grad[i]), minW, maxW);
      const val = rcObj(cand);
      if (val < bestVal - 1e-14) {
        w = cand; bestVal = val; improved = true; break;
      }
      lr *= 0.5;
    }
    if (!improved || lr < 1e-7) break;
    lr = Math.min(0.25, lr * 1.15);
  }
  return w;
}

/** Deterministic mean-variance frontier + constrained Max-Sharpe solver. */
export function solveMaxSharpeAndFrontier(means, cov, minW = 0, maxW = 1, rfPerPeriod = 0) {
  const n = means.length;
  const L = estimateTopEigenvalue(cov) * 1.05;
  const step = 1 / L;

  const solveLambda = lambda => {
    let w = projectCappedSimplex(new Array(n).fill(1 / n), minW, maxW);
    let y = w.slice();
    let t = 1;
    for (let iter = 0; iter < 500; iter++) {
      const sw = matVec(cov, y);
      const next = projectCappedSimplex(y.map((yi, i) => yi - step * (sw[i] - lambda * means[i])), minW, maxW);
      const tNext = 0.5 * (1 + Math.sqrt(1 + 4 * t * t));
      const beta = (t - 1) / tNext;
      let diff = 0;
      for (let i = 0; i < n; i++) {
        diff = Math.max(diff, Math.abs(next[i] - w[i]));
        y[i] = next[i] + beta * (next[i] - w[i]);
      }
      w = next; t = tNext;
      if (diff < 1e-10) break;
    }
    return w;
  };

  const sharpeOf = w => {
    const ret = dot(w, means) - rfPerPeriod;
    const sigma = Math.sqrt(portfolioVariance(w, cov));
    return sigma > 1e-12 ? ret / sigma : -Infinity;
  };

  const wMinVar = solveMinVariance(cov, minW, maxW);
  const maxMean = Math.max(...means);
  const minVarSigma = Math.sqrt(portfolioVariance(wMinVar, cov));
  const scale = Math.max(1e-6, (minVarSigma * minVarSigma) / Math.max(1e-6, Math.abs(maxMean) + 1e-4));

  // Deterministic geometric grid of risk-tolerance lambdas for efficient frontier.
  const lambdas = [0];
  for (let k = -4; k <= 16; k++) lambdas.push(scale * Math.pow(1.6, k));

  const frontier = [];
  let bestW = wMinVar;
  let bestSharpe = sharpeOf(wMinVar);
  let bestIdx = 0;

  for (let i = 0; i < lambdas.length; i++) {
    const w = i === 0 ? wMinVar : solveLambda(lambdas[i]);
    const ret = dot(w, means);
    const vol = Math.sqrt(portfolioVariance(w, cov));
    const sr = sharpeOf(w);
    frontier.push({ lambda: lambdas[i], periodReturn: ret, periodVol: vol, periodSharpe: sr, weights: w });
    if (sr > bestSharpe + 1e-12) {
      bestSharpe = sr; bestW = w; bestIdx = i;
    }
  }

  // Local golden-section refinement around best grid lambda.
  const loL = bestIdx > 0 ? lambdas[bestIdx - 1] : 0;
  const hiL = bestIdx + 1 < lambdas.length ? lambdas[bestIdx + 1] : lambdas[bestIdx] * 4;
  let a = loL, b = hiL;
  const gr = (Math.sqrt(5) - 1) / 2;
  for (let iter = 0; iter < 18; iter++) {
    const c = b - gr * (b - a), d = a + gr * (b - a);
    const wc = solveLambda(c), wd = solveLambda(d);
    const sc = sharpeOf(wc), sd = sharpeOf(wd);
    if (sc > bestSharpe + 1e-12) { bestSharpe = sc; bestW = wc; }
    if (sd > bestSharpe + 1e-12) { bestSharpe = sd; bestW = wd; }
    if (sc > sd) b = d; else a = c;
  }

  return { weights: bestW, frontier };
}
