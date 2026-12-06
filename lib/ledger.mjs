// Pure plain-English consumer wallet digest, spam/dust filter, FIFO & Average-Cost ledger, and reconciliation CSV export.

import {
  ATTRIBUTION,
  ATTRIBUTION_URL,
  FIAT_SYMBOLS,
  MINT_TO_CG_ID,
  SOL_MINT,
  SUPPORTED_FIATS,
  findNearestSeriesPrice,
  isSuspiciousTokenLabel,
} from './coingecko.mjs';

export function normalizeFiat(raw) {
  const up = String(raw || 'USD').toUpperCase();
  return SUPPORTED_FIATS.includes(up) ? up : 'USD';
}

export function normalizeMethod(raw) {
  const up = String(raw || 'FIFO').toUpperCase();
  return up === 'AVG' ? 'AVG' : 'FIFO';
}

export function fmtAmount(n) {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (abs >= 0.001) return n.toLocaleString('en-US', { maximumFractionDigits: 5 });
  return n.toLocaleString('en-US', { maximumFractionDigits: 7 });
}

export function fmtFiatValue(usdValue, fiatCode, fxRate, { unitPrice = false } = {}) {
  if (usdValue === null || usdValue === undefined || !Number.isFinite(usdValue) || !fxRate) {
    return null;
  }
  const converted = usdValue * fxRate;
  const abs = Math.abs(converted);
  if (unitPrice && abs > 0 && abs < 0.01) {
    return Number(converted.toPrecision(4));
  }
  const digits = fiatCode === 'JPY' ? 0 : abs > 0 && abs < 1 ? 4 : 2;
  return Number(converted.toFixed(digits));
}

export function classifyHoldings(holdings, tokenMap, fxRate, fiatCode, { queriedMints = null } = {}) {
  const verifiedHoldings = [];
  const hiddenSpamOrDust = [];
  const unqueriedHoldings = [];
  let totalPortfolioUsd = 0;

  for (const h of holdings) {
    const cg = tokenMap.get(h.mint);
    const known = MINT_TO_CG_ID[h.mint];
    const wasQueried = !queriedMints || queriedMints.has(h.mint) || Boolean(cg);

    const symbol = cg?.symbol || known?.symbol || `${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`;
    const name = cg?.name || known?.name || (wasQueried ? 'Unpriced Solana Token' : 'Not Yet Quoted');
    const priceUsd = cg?.priceUsd ?? null;
    const valueUsd = priceUsd !== null && priceUsd > 0 ? h.amount * priceUsd : null;
    const suspicious = isSuspiciousTokenLabel(symbol, name);

    const row = {
      mint: h.mint,
      symbol,
      name,
      amount: h.amount,
      priceUsd,
      valueUsd,
      valueFiat: fmtFiatValue(valueUsd, fiatCode, fxRate),
      imageUrl: cg?.imageUrl || null,
      program: h.program,
      filterReason: null,
    };

    if (!wasQueried) {
      row.filterReason = 'Beyond 90-token live quote cap (not queried)';
      unqueriedHoldings.push(row);
    } else if (suspicious) {
      row.filterReason = 'Suspicious link or airdrop spam name';
      hiddenSpamOrDust.push(row);
    } else if (priceUsd === null || priceUsd <= 0) {
      row.filterReason = 'No verified CoinGecko market price';
      hiddenSpamOrDust.push(row);
    } else if (h.mint !== SOL_MINT && (valueUsd === null || valueUsd < 1.0)) {
      row.filterReason = 'Dust balance under $1.00';
      hiddenSpamOrDust.push(row);
    } else {
      totalPortfolioUsd += valueUsd || 0;
      verifiedHoldings.push(row);
    }
  }

  verifiedHoldings.sort((a, b) => (b.valueUsd || 0) - (a.valueUsd || 0));
  hiddenSpamOrDust.sort((a, b) => (b.valueUsd || 0) - (a.valueUsd || 0));

  return {
    verifiedHoldings,
    hiddenSpamOrDust,
    unqueriedHoldings,
    totalPortfolioUsd,
    totalPortfolioFiat: fmtFiatValue(totalPortfolioUsd, fiatCode, fxRate),
  };
}

export function buildConsumerLedger({
  chainSnapshot,
  tokenMap,
  seriesByMint,
  fxRates,
  fiatCode = 'USD',
  method = 'FIFO',
  queriedMints = null,
}) {
  const fiat = normalizeFiat(fiatCode);
  const accountingMethod = normalizeMethod(method);
  const rawFx = fiat === 'USD' ? 1 : Number(fxRates?.[fiat]);
  if (fiat !== 'USD' && (!Number.isFinite(rawFx) || rawFx <= 0)) {
    const err = new Error(`Live CoinGecko FX rate for ${fiat} is currently unavailable.`);
    err.status = 503;
    throw err;
  }
  const fxRate = rawFx;
  const fiatSymbol = FIAT_SYMBOLS[fiat] || '$';

  const holdingsResult = classifyHoldings(chainSnapshot.holdings, tokenMap, fxRate, fiat, { queriedMints });

  // Process transactions chronologically (oldest -> newest) for accurate FIFO / Average Cost accounting
  const chrono = [...chainSnapshot.transactions].sort((a, b) => (a.blockTime || 0) - (b.blockTime || 0));

  // Derive opening pre-window balance per mint from live ending balance minus net in-window delta.
  // When ending balance > net in-window delta, the wallet already held units before this window;
  // seeding an explicit unknown-cost pre-window lot prevents FIFO / AVG from falsely matching newer purchases first.
  const holdingsDegraded = (chainSnapshot.rpcDegradedNotes || []).some((n) =>
    /holdings unavailable/i.test(n),
  );
  const endingByMint = new Map();
  for (const h of chainSnapshot.holdings || []) {
    endingByMint.set(h.mint, (endingByMint.get(h.mint) || 0) + Number(h.amount || 0));
  }
  const netWindowDeltaByMint = new Map();
  for (const tx of chrono) {
    if (tx.failed) continue;
    for (const l of tx.inflows || []) {
      netWindowDeltaByMint.set(l.mint, (netWindowDeltaByMint.get(l.mint) || 0) + Number(l.amount || 0));
    }
    for (const l of tx.outflows || []) {
      netWindowDeltaByMint.set(l.mint, (netWindowDeltaByMint.get(l.mint) || 0) - Number(l.amount || 0));
    }
    if (tx.feeSol > 0) {
      netWindowDeltaByMint.set(SOL_MINT, (netWindowDeltaByMint.get(SOL_MINT) || 0) - Number(tx.feeSol));
    }
  }

  // Lot inventory by mint: [{ qty, unitCostUsd: number | null, acquiredAt: string | null, preWindow: boolean }]
  const lotsByMint = new Map();
  if (!holdingsDegraded) {
    const allSeenMints = new Set([...endingByMint.keys(), ...netWindowDeltaByMint.keys()]);
    for (const mint of allSeenMints) {
      const ending = endingByMint.get(mint) || 0;
      const netDelta = netWindowDeltaByMint.get(mint) || 0;
      const opening = ending - netDelta;
      if (opening > 1e-6) {
        lotsByMint.set(mint, [{ qty: opening, unitCostUsd: null, acquiredAt: null, preWindow: true }]);
      }
    }
  }

  let totalFeesUsd = 0;
  let totalFeesSol = 0;
  let totalInflowUsd = 0;
  let totalOutflowUsd = 0;
  let realizedGainLossUsd = 0;
  let realizedMatchedCount = 0;
  let preWindowDisposalCount = 0;
  let unpricedTxCount = 0;

  const ledgerEntries = [];

  for (const tx of chrono) {
    const solSeries = seriesByMint.get(SOL_MINT);
    const solHist = solSeries ? findNearestSeriesPrice(solSeries.series, tx.blockTime) : null;
    const solLivePriceUsd = tokenMap.get(SOL_MINT)?.priceUsd ?? null;
    const feePriceUsd = solHist?.priceUsd ?? solLivePriceUsd;
    const feeUsd = feePriceUsd !== null ? tx.feeSol * feePriceUsd : null;

    totalFeesSol += tx.feeSol;
    if (feeUsd !== null) totalFeesUsd += feeUsd;

    const enrichLeg = (leg, direction) => {
      const cg = tokenMap.get(leg.mint);
      const known = MINT_TO_CG_ID[leg.mint];
      const symbol = cg?.symbol || known?.symbol || `${leg.mint.slice(0, 4)}…${leg.mint.slice(-4)}`;
      const name = cg?.name || known?.name || 'Solana Token';
      const seriesObj = seriesByMint.get(leg.mint);
      const hist = seriesObj ? findNearestSeriesPrice(seriesObj.series, tx.blockTime) : null;
      const livePriceUsd = cg?.priceUsd ?? null;

      const historicalPriceUsd = hist?.priceUsd ?? null;
      const valueThenUsd = historicalPriceUsd !== null ? leg.amount * historicalPriceUsd : null;
      const valueTodayUsd = livePriceUsd !== null ? leg.amount * livePriceUsd : null;
      const driftPct =
        valueThenUsd !== null && valueThenUsd > 0 && valueTodayUsd !== null
          ? Number((((valueTodayUsd - valueThenUsd) / valueThenUsd) * 100).toFixed(2))
          : null;

      return {
        direction,
        mint: leg.mint,
        symbol,
        name,
        amount: leg.amount,
        historicalPriceUsd,
        historicalPriceFiat: fmtFiatValue(historicalPriceUsd, fiat, fxRate, { unitPrice: true }),
        valueThenUsd,
        valueThenFiat: fmtFiatValue(valueThenUsd, fiat, fxRate),
        livePriceUsd,
        valueTodayUsd,
        valueTodayFiat: fmtFiatValue(valueTodayUsd, fiat, fxRate),
        driftPct,
        matchedTimestampSec: hist?.matchedTimestampSec ?? null,
        timestampDeltaMinutes: hist?.deltaMinutes ?? null,
        priceSource: hist ? seriesObj.source : null,
        pricingStatus: hist ? 'VERIFIED_HISTORICAL' : 'UNPRICED',
      };
    };

    const inflows = tx.inflows.map((l) => enrichLeg(l, 'IN'));
    const outflows = tx.outflows.map((l) => enrichLeg(l, 'OUT'));

    // Counter-leg refinement ONLY when BOTH legs already have verified CoinGecko historical pricing:
    // if a long-tail SPL token has NO CoinGecko historical price at all, it stays strictly UNPRICED and excluded.
    // When it DOES have CoinGecko hourly OHLCV pricing and pairs 1-to-1 with a liquid benchmark (SOL/USDC/etc.),
    // refine execution value to the benchmark counter-leg's timestamp valuation so intra-hour round trips don't collapse to $0.
    if (tx.kind === 'SWAP' && inflows.length === 1 && outflows.length === 1) {
      const inLeg = inflows[0];
      const outLeg = outflows[0];
      const bothPriced = inLeg.valueThenUsd !== null && outLeg.valueThenUsd !== null;
      const inIsBench = Boolean(MINT_TO_CG_ID[inLeg.mint]);
      const outIsBench = Boolean(MINT_TO_CG_ID[outLeg.mint]);

      if (bothPriced && inIsBench && !outIsBench && outLeg.amount > 0) {
        outLeg.valueThenUsd = inLeg.valueThenUsd;
        outLeg.valueThenFiat = fmtFiatValue(outLeg.valueThenUsd, fiat, fxRate);
        outLeg.historicalPriceUsd = outLeg.valueThenUsd / outLeg.amount;
        outLeg.historicalPriceFiat = fmtFiatValue(outLeg.historicalPriceUsd, fiat, fxRate, { unitPrice: true });
        outLeg.matchedTimestampSec = inLeg.matchedTimestampSec;
        outLeg.timestampDeltaMinutes = inLeg.timestampDeltaMinutes;
        outLeg.priceSource = `CoinGecko Counter-Leg (${inLeg.symbol}) · Pool verified`;
        outLeg.driftPct =
          outLeg.valueThenUsd > 0 && outLeg.valueTodayUsd !== null
            ? Number((((outLeg.valueTodayUsd - outLeg.valueThenUsd) / outLeg.valueThenUsd) * 100).toFixed(2))
            : null;
      } else if (bothPriced && outIsBench && !inIsBench && inLeg.amount > 0) {
        inLeg.valueThenUsd = outLeg.valueThenUsd;
        inLeg.valueThenFiat = fmtFiatValue(inLeg.valueThenUsd, fiat, fxRate);
        inLeg.historicalPriceUsd = inLeg.valueThenUsd / inLeg.amount;
        inLeg.historicalPriceFiat = fmtFiatValue(inLeg.historicalPriceUsd, fiat, fxRate, { unitPrice: true });
        inLeg.matchedTimestampSec = outLeg.matchedTimestampSec;
        inLeg.timestampDeltaMinutes = outLeg.timestampDeltaMinutes;
        inLeg.priceSource = `CoinGecko Counter-Leg (${outLeg.symbol}) · Pool verified`;
        inLeg.driftPct =
          inLeg.valueThenUsd > 0 && inLeg.valueTodayUsd !== null
            ? Number((((inLeg.valueTodayUsd - inLeg.valueThenUsd) / inLeg.valueThenUsd) * 100).toFixed(2))
            : null;
      }
    }

    let txRealizedUsd = null;
    let txCostBasisUsd = null;
    let txProceedsUsd = null;
    let txMatchedProceedsUsd = null;
    let basisStatus = 'NO_TAX_EVENT';
    let basisNote = 'Network fee only';

    if (tx.failed) {
      basisStatus = 'FAILED';
      basisNote = 'Transaction failed on-chain (fee only)';
    } else if (tx.kind === 'SWAP') {
      // Only explicit SWAP transactions consume/open realized cost-basis lots;
      // plain SEND / RECEIVE transfers are preserved separately so self-transfers are never treated as taxable sales.
      let disposalsRealized = 0;
      let disposalsCost = 0;
      let disposalsMatchedProceeds = 0;
      let disposalsTotalProceeds = 0;
      let anyMatched = false;
      let anyPreWindow = false;
      let anyUnpriced = false;

      for (const out of outflows) {
        if (out.valueThenUsd === null) {
          anyUnpriced = true;
          continue;
        }
        totalOutflowUsd += out.valueThenUsd;
        disposalsTotalProceeds += out.valueThenUsd;

        const lots = lotsByMint.get(out.mint) || [];
        let remaining = out.amount;

        if (accountingMethod === 'AVG') {
          const hasUnknownOpening = lots.some((l) => l.preWindow || l.unitCostUsd === null);
          const totalQty = lots.reduce((acc, l) => acc + l.qty, 0);
          if (hasUnknownOpening) {
            // Cannot compute true weighted-average cost when pre-window opening lots have unknown basis
            anyPreWindow = true;
            let toDeduct = remaining;
            while (toDeduct > 1e-9 && lots.length > 0) {
              const head = lots[0];
              const take = Math.min(toDeduct, head.qty);
              head.qty -= take;
              toDeduct -= take;
              if (head.qty <= 1e-9) lots.shift();
            }
            lotsByMint.set(out.mint, lots);
          } else if (totalQty > 1e-9) {
            const totalCost = lots.reduce((acc, l) => acc + l.qty * l.unitCostUsd, 0);
            const avgUnitCost = totalCost / totalQty;
            const take = Math.min(remaining, totalQty);
            const matchedCost = take * avgUnitCost;
            const matchedProceeds = take * out.historicalPriceUsd;
            disposalsCost += matchedCost;
            disposalsMatchedProceeds += matchedProceeds;
            disposalsRealized += matchedProceeds - matchedCost;
            anyMatched = true;
            remaining -= take;

            const newQty = totalQty - take;
            if (newQty > 1e-9) {
              lotsByMint.set(out.mint, [
                { qty: newQty, unitCostUsd: avgUnitCost, acquiredAt: lots[0].acquiredAt, preWindow: false },
              ]);
            } else {
              lotsByMint.set(out.mint, []);
            }
            if (remaining > 1e-6) anyPreWindow = true;
          } else {
            anyPreWindow = true;
          }
        } else {
          // Strict FIFO: consumes oldest lots first (including unknown-cost pre-window opening balances)
          while (remaining > 1e-9 && lots.length > 0) {
            const head = lots[0];
            const take = Math.min(remaining, head.qty);
            if (head.preWindow || head.unitCostUsd === null) {
              anyPreWindow = true;
            } else {
              const matchedCost = take * head.unitCostUsd;
              const matchedProceeds = take * out.historicalPriceUsd;
              disposalsCost += matchedCost;
              disposalsMatchedProceeds += matchedProceeds;
              disposalsRealized += matchedProceeds - matchedCost;
              anyMatched = true;
            }
            head.qty -= take;
            remaining -= take;
            if (head.qty <= 1e-9) lots.shift();
          }
          lotsByMint.set(out.mint, lots);
          if (remaining > 1e-6) {
            anyPreWindow = true;
          }
        }
      }

      // Acquisitions inside SWAP open new cost-basis lots ONLY when CoinGecko historical pricing exists
      for (const inc of inflows) {
        if (inc.valueThenUsd === null) {
          anyUnpriced = true;
          continue;
        }
        totalInflowUsd += inc.valueThenUsd;
        const lots = lotsByMint.get(inc.mint) || [];
        lots.push({
          qty: inc.amount,
          unitCostUsd: inc.historicalPriceUsd,
          acquiredAt: tx.timestampIso,
          preWindow: false,
        });
        lotsByMint.set(inc.mint, lots);
      }

      txProceedsUsd = disposalsTotalProceeds > 0 ? disposalsTotalProceeds : null;
      if (anyUnpriced && !anyMatched && disposalsTotalProceeds === 0) {
        basisStatus = 'UNPRICED';
        basisNote = 'Unpriced on CoinGecko (excluded from basis)';
        unpricedTxCount += 1;
      } else if (anyMatched && !anyPreWindow) {
        txMatchedProceedsUsd = disposalsMatchedProceeds;
        txCostBasisUsd = disposalsCost;
        txRealizedUsd = disposalsRealized;
        realizedGainLossUsd += disposalsRealized;
        realizedMatchedCount += 1;
        basisStatus = 'REALIZED';
        const sign = disposalsRealized >= 0 ? '+' : '-';
        const fiatVal = fmtFiatValue(Math.abs(disposalsRealized), fiat, fxRate);
        const fiatStr =
          fiatVal === null
            ? '0.00'
            : fiat === 'JPY'
              ? Math.round(fiatVal).toLocaleString('en-US')
              : fiatVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        basisNote = `${accountingMethod} realized ${sign}${fiatSymbol}${fiatStr}`;
      } else if (anyMatched && anyPreWindow) {
        txMatchedProceedsUsd = disposalsMatchedProceeds;
        txCostBasisUsd = disposalsCost;
        txRealizedUsd = disposalsRealized;
        realizedGainLossUsd += disposalsRealized;
        realizedMatchedCount += 1;
        preWindowDisposalCount += 1;
        basisStatus = 'PARTIAL_WINDOW';
        basisNote = 'Partial match (earlier balance held before window)';
      } else if (anyPreWindow) {
        preWindowDisposalCount += 1;
        basisStatus = 'PRE_WINDOW_HOLDING';
        basisNote = 'Held before window (prior cost basis needed)';
      }
    } else if (tx.kind === 'RECEIVE') {
      // Ordinary incoming transfers: track timestamp value & add as unknown-origin/transfer lot (not a realized swap)
      let anyPriced = false;
      for (const inc of inflows) {
        if (inc.valueThenUsd === null) continue;
        anyPriced = true;
        totalInflowUsd += inc.valueThenUsd;
        const lots = lotsByMint.get(inc.mint) || [];
        lots.push({
          qty: inc.amount,
          unitCostUsd: null, // Transfer origin unknown (could be self-transfer vs. income)
          acquiredAt: tx.timestampIso,
          preWindow: true,
        });
        lotsByMint.set(inc.mint, lots);
      }
      if (anyPriced) {
        basisStatus = 'TRANSFER_IN';
        basisNote = 'Transfer in (review: self-transfer vs. income)';
      } else {
        basisStatus = 'UNPRICED';
        basisNote = 'Unpriced incoming token (excluded)';
        unpricedTxCount += 1;
      }
    } else if (tx.kind === 'SEND') {
      // Ordinary outgoing transfers: deduct inventory cleanly without fabricating a taxable sale
      let anyPriced = false;
      for (const out of outflows) {
        if (out.valueThenUsd !== null) {
          anyPriced = true;
          totalOutflowUsd += out.valueThenUsd;
        }
        const lots = lotsByMint.get(out.mint) || [];
        let remaining = out.amount;
        while (remaining > 1e-9 && lots.length > 0) {
          const head = lots[0];
          const take = Math.min(remaining, head.qty);
          head.qty -= take;
          remaining -= take;
          if (head.qty <= 1e-9) lots.shift();
        }
        lotsByMint.set(out.mint, lots);
      }
      if (anyPriced) {
        basisStatus = 'TRANSFER_OUT';
        basisNote = 'Transfer out (review: self-transfer vs. spend)';
      } else {
        basisStatus = 'UNPRICED';
        basisNote = 'Unpriced outgoing token (excluded)';
        unpricedTxCount += 1;
      }
    }

    // Build human-friendly plain-English headline
    let plainTitle = 'App / Contract Interaction';
    if (tx.kind === 'FAILED') {
      plainTitle = 'Failed transaction (fee only)';
    } else if (tx.kind === 'SWAP') {
      const outText = outflows.slice(0, 2).map((l) => `${fmtAmount(l.amount)} ${l.symbol}`).join(' + ');
      const inText = inflows.slice(0, 2).map((l) => `${fmtAmount(l.amount)} ${l.symbol}`).join(' + ');
      plainTitle = `Swapped ${outText} → ${inText}`;
    } else if (tx.kind === 'RECEIVE') {
      plainTitle = `Received ${inflows.slice(0, 2).map((l) => `${fmtAmount(l.amount)} ${l.symbol}`).join(' + ')}`;
    } else if (tx.kind === 'SEND') {
      plainTitle = `Sent ${outflows.slice(0, 2).map((l) => `${fmtAmount(l.amount)} ${l.symbol}`).join(' + ')}`;
    }

    // Headline value at transaction time & today
    const primaryLegs = tx.kind === 'SWAP' ? inflows : tx.kind === 'RECEIVE' ? inflows : outflows;
    const pricedPrimary = primaryLegs.filter((l) => l.valueThenUsd !== null);
    const primaryValueThenUsd =
      pricedPrimary.length > 0 ? pricedPrimary.reduce((a, b) => a + b.valueThenUsd, 0) : null;
    const primaryValueTodayUsd =
      pricedPrimary.length > 0 && pricedPrimary.every((l) => l.valueTodayUsd !== null)
        ? pricedPrimary.reduce((a, b) => a + b.valueTodayUsd, 0)
        : null;
    const primaryDriftPct =
      primaryValueThenUsd && primaryValueThenUsd > 0 && primaryValueTodayUsd !== null
        ? Number((((primaryValueTodayUsd - primaryValueThenUsd) / primaryValueThenUsd) * 100).toFixed(2))
        : null;

    ledgerEntries.push({
      signature: tx.signature,
      blockTime: tx.blockTime,
      timestampIso: tx.timestampIso,
      kind: tx.kind,
      plainTitle,
      inflows,
      outflows,
      feeSol: tx.feeSol,
      feeUsd,
      feeFiat: fmtFiatValue(feeUsd, fiat, fxRate),
      valueThenUsd: primaryValueThenUsd,
      valueThenFiat: fmtFiatValue(primaryValueThenUsd, fiat, fxRate),
      valueTodayUsd: primaryValueTodayUsd,
      valueTodayFiat: fmtFiatValue(primaryValueTodayUsd, fiat, fxRate),
      driftPct: primaryDriftPct,
      proceedsUsd: txProceedsUsd,
      proceedsFiat: fmtFiatValue(txProceedsUsd, fiat, fxRate),
      matchedProceedsUsd: txMatchedProceedsUsd,
      matchedProceedsFiat: fmtFiatValue(txMatchedProceedsUsd, fiat, fxRate),
      costBasisUsd: txCostBasisUsd,
      costBasisFiat: fmtFiatValue(txCostBasisUsd, fiat, fxRate),
      realizedGainLossUsd: txRealizedUsd,
      realizedGainLossFiat: fmtFiatValue(txRealizedUsd, fiat, fxRate),
      basisStatus,
      basisNote,
    });
  }

  // Return newest-first for visual statement
  ledgerEntries.reverse();

  const totalVolumeUsd = totalInflowUsd + totalOutflowUsd;
  const totalVolumeFiat = fmtFiatValue(totalVolumeUsd, fiat, fxRate);
  const totalFeesFiat = fmtFiatValue(totalFeesUsd, fiat, fxRate);
  const realizedGainLossFiat = fmtFiatValue(realizedGainLossUsd, fiat, fxRate);

  const spamCount = holdingsResult.hiddenSpamOrDust.length;
  const unqueriedCount = holdingsResult.unqueriedHoldings.length;
  const feeDisplay =
    totalFeesFiat !== null
      ? `${fiatSymbol}${Math.abs(totalFeesFiat) < 0.01 ? totalFeesFiat.toFixed(4) : totalFeesFiat.toFixed(fiat === 'JPY' ? 0 : 2)}`
      : `${totalFeesSol.toFixed(5)} SOL`;
  const volDisplay =
    totalVolumeFiat !== null
      ? `${fiatSymbol}${totalVolumeFiat.toLocaleString('en-US', { maximumFractionDigits: fiat === 'JPY' ? 0 : 2 })}`
      : 'unpriced';

  const hiddenPhrase =
    spamCount > 0 && unqueriedCount > 0
      ? ` ${spamCount} unpriced/dust hidden (${unqueriedCount} beyond 90-token cap).`
      : spamCount > 0
        ? ` ${spamCount} unpriced/dust hidden.`
        : '';

  const digestSentence =
    ledgerEntries.length === 0
      ? 'No recent confirmed transactions returned for this wallet window.'
      : `Last ${ledgerEntries.length} confirmed Solana tx · ${volDisplay} priced volume · ${feeDisplay} fees.${hiddenPhrase}`;

  return {
    wallet: chainSnapshot.address,
    currency: fiat,
    currencySymbol: fiatSymbol,
    fxRateFromUsd: fxRate,
    accountingMethod,
    digestSentence,
    summary: {
      totalPortfolioUsd: holdingsResult.totalPortfolioUsd,
      totalPortfolioFiat: holdingsResult.totalPortfolioFiat,
      verifiedTokenCount: holdingsResult.verifiedHoldings.length,
      hiddenSpamCount: spamCount,
      unqueriedHoldingsCount: unqueriedCount,
      balanceCoverageIncomplete: unqueriedCount > 0 || holdingsDegraded,
      txScannedCount: chainSnapshot.txScannedCount,
      txParsedCount: chainSnapshot.txParsedCount,
      txSkippedCount: chainSnapshot.txSkippedCount,
      totalInflowFiat: fmtFiatValue(totalInflowUsd, fiat, fxRate),
      totalOutflowFiat: fmtFiatValue(totalOutflowUsd, fiat, fxRate),
      totalVolumeFiat,
      totalFeesSol: Number(totalFeesSol.toFixed(6)),
      totalFeesFiat,
      realizedGainLossFiat,
      realizedMatchedCount,
      preWindowDisposalCount,
      unpricedTxCount,
    },
    holdings: holdingsResult.verifiedHoldings,
    hiddenSpamOrDust: holdingsResult.hiddenSpamOrDust,
    unqueriedHoldings: holdingsResult.unqueriedHoldings,
    entries: ledgerEntries,
    rpcDegradedNotes: chainSnapshot.rpcDegradedNotes || [],
    attribution: ATTRIBUTION,
    attributionUrl: ATTRIBUTION_URL,
  };
}

function csvSafeCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildTaxCsv(ledger) {
  const fiat = ledger.currency;
  const headers = [
    'Date (UTC)',
    'Activity Type',
    'Description',
    'Received Assets',
    'Received Quantities',
    'Sent Assets',
    'Sent Quantities',
    `Value at Timestamp (${fiat})`,
    `Total Disposal Value (${fiat})`,
    `Matched Proceeds (${fiat})`,
    `Matched Cost Basis (${fiat})`,
    `Realized Gain/Loss (${fiat})`,
    `Network Fee (${fiat})`,
    'Accounting Method',
    'Basis Status',
    'CoinGecko Price Source',
    'Solana Signature',
  ];

  const lines = [headers.map(csvSafeCell).join(',')];
  for (const e of ledger.entries) {
    const inSymbols = (e.inflows || []).map((l) => l.symbol).join('; ');
    const inAmounts = (e.inflows || []).map((l) => l.amount).join('; ');
    const outSymbols = (e.outflows || []).map((l) => l.symbol).join('; ');
    const outAmounts = (e.outflows || []).map((l) => l.amount).join('; ');
    const sources = [...new Set([...(e.inflows || []), ...(e.outflows || [])].map((l) => l.priceSource).filter(Boolean))];
    const source = sources.length > 0 ? sources.join('; ') : 'N/A';

    lines.push(
      [
        e.timestampIso || '',
        e.kind,
        e.plainTitle,
        inSymbols,
        inAmounts,
        outSymbols,
        outAmounts,
        e.valueThenFiat ?? '',
        e.proceedsFiat ?? '',
        e.matchedProceedsFiat ?? '',
        e.costBasisFiat ?? '',
        e.realizedGainLossFiat ?? '',
        e.feeFiat ?? '',
        ledger.accountingMethod,
        e.basisStatus,
        source,
        e.signature,
      ]
        .map(csvSafeCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
