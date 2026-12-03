/**
 * ============================================================================
 * OPTIONS CHAIN SCANNER — by Delta threshold + top-2 Open Interest per expiry
 * ============================================================================
 *
 * THIS VERSION'S CHANGE: PER-SHEET INPUT VIA "Input" TAB
 * ----------------------------------------------------------------------------
 * Instead of reading Type/Delta/MinExpiry/MaxExpiry/MinStrike from row 2 of
 * the active sheet, this version reads TICKER from the active sheet (row 2,
 * col B, same as before) but pulls the rest of the config from a dedicated
 * "Input" sheet, using a labeled block that matches the active sheet's name.
 *
 * Expected "Input" sheet layout (col A = label, col B = value):
 *
 *   Quick
 *   Type        C
 *   Delta       0.7
 *   MinExpiry   180
 *   MaxExpiry   60
 *   MinStrike   70.00
 *
 *   Leap
 *   Type        C
 *   Delta       0.7
 *   MinExpiry   365
 *   MaxExpiry   60
 *   MinStrike   70.00
 *
 *
 * The block header in column A must exactly match the sheet name you're
 * running the scan from (case-insensitive) — e.g. running the menu item
 * while on the "Leap" tab reads the "Leap" block. Labels are matched
 * case/space-insensitively (MinExpiry, Min Expiry, minexpiry all work).
 * A blank row or an unrecognized label ends the block.
 *
 * MaxExpiry may be left blank — it's only used when Type = P anyway.
 * Type, Delta, MinExpiry, and MinStrike are required.
 *
 * NOTHING ELSE ABOUT THE SCAN LOGIC HAS CHANGED — same Yahoo fetch, same
 * Black-Scholes delta filter, same strike floor/ceiling and expiry window
 * behavior, same output columns, same highlight/trailing-formula logic.
 * See the field-by-field meaning of Type/Delta/MinExpiry/MaxExpiry/MinStrike
 * below (carried over from the row-2-seed version):
 *
 *   Type      = "C" or "P" — option type.
 *   Delta     = Delta threshold (numeric).
 *   MinExpiry = Min expiry window, in DAYS from today (e.g. 120). Applies
 *               to both Calls and Puts.
 *   MinStrike = Strike floor/ceiling, as a percentage. Direction depends
 *               on Type:
 *                 Type = C (call): FLOOR — candidate strikes must be >=
 *                      underlyingPrice * (MinStrike / 100).
 *                 Type = P (put):  CEILING instead — candidate strikes
 *                      must be <= underlyingPrice * (1 + MinStrike / 100).
 *               Leave blank/0 for no strike bound.
 *   MaxExpiry = Max expiry window, in DAYS from today. ONLY used when
 *               Type = P — an upper bound on top of MinExpiry's existing
 *               lower bound. Ignored entirely for calls. Leave blank for
 *               no ceiling.
 *
 * OUTPUT (unchanged from before):
 *
 *   A Rank
 *   B Ticker
 *   C Expiry
 *   D Strike
 *   E Delta
 *   F Current IV
 *   G Current Stock Price
 *   H Price
 *   I Bid
 *   J Ask
 *   K Diff (Ask - Bid), computed directly by the script
 *   L Volume
 *   M Open Interest
 *
 * N onward (Net Price, Extra from current price, # of days, Next Catalyst,
 * Date, etc.) are NOT written by this scanner — they're your own formulas.
 * N:P specifically (Net Price, Extra from current price, # of days) DO get
 * auto-extended: if a scan produces more rows than the last one, whatever
 * formula sits in the lowest row of N:P gets copied down (relative
 * references adjusting automatically) to cover the new rows, so they're
 * never left blank just because a scan grew. See reconcileTrailingFormulas_
 * below. Q and beyond are never touched at all.
 *
 * S:U are explicitly cleared on every scan and never written to again —
 * this used to hold a "Scan Date" column; that's been removed per request.
 *
 * IMPORTANT:
 * The old "J2:L2 master formula" mechanism has been removed. K is a plain
 * computed value (Ask - Bid) for every row, not a copied formula.
 *
 * ----------------------------------------------------------------------------
 * NAMING NOTE (added when merging with the Momentum Validator project):
 * This file's menu entry point and two of its private helpers were renamed
 * to avoid colliding with same-named functions in Momentum.gs:
 *   scanChainByDelta   -> runDeepDiveScan     (menu function)
 *   blackScholesDelta_ -> blackScholesDeltaDeepDive_
 *   round2_            -> round2DeepDive_
 * The OLD blackScholesDelta_ collision was the dangerous one — Momentum.gs's
 * version takes (stockPrice, strike, daysToExpiry, ivPercent, optionType),
 * this file's takes (S, K, T, r, q, sigma, optionType); whichever one lost
 * the silent override would have fed the wrong arguments into the wrong
 * formula with no error. round2_ was a harmless duplicate (identical logic
 * in both files) but renamed anyway for future-proofing. Everything else in
 * this file was already uniquely named and is untouched.
 * ----------------------------------------------------------------------------
 *
 * MOBILE REMOTE COMPATIBILITY (added alongside MobileRemote.gs):
 * runDeepDiveScan() now takes an optional tickerOverride parameter and no
 * longer calls SpreadsheetApp.getUi() directly — both were required for
 * this to run from a web app request (no interactive UI at all, and no
 * way to know a phone's typed ticker except as a real parameter). See:
 *   - SCAN_CONFIG.SHEET_NAME is now pinned to 'DeepDive' instead of null
 *     (null meant "whatever sheet is currently active," which is not a
 *     safe assumption when triggered from a phone with no guarantee about
 *     which tab was last open on desktop).
 *   - tryGetUi_() / notify_() (both defined in Momentum.gs, shared across
 *     this whole Apps Script project) replace the direct getUi()/alert()
 *     calls, so every failure path degrades to the Log tab instead of
 *     throwing when there's no interactive session.
 *   - applyDeepDiveSeedDefaults_() fills in any blank Type/Delta/MinExpiry/
 *     MaxExpiry/MinStrike cells with sensible defaults (and writes them
 *     back into C2:G2) so a mobile run with just a typed ticker still has
 *     a complete, visible configuration afterward — a value you've
 *     actually set yourself is always left alone.
 * ============================================================================
 */


var INPUT_SHEET_NAME = 'Input';


var SCAN_CONFIG = {
  SHEET_NAME: 'DeepDive',  // pinned explicitly — see MOBILE REMOTE COMPATIBILITY note above
  SEED_ROW: 2,
  FIRST_OUTPUT_ROW: 3,


  COL: {
    RANK: 1,               // A
    TICKER: 2,             // B
    EXPIRY: 3,             // C
    STRIKE: 4,             // D
    DELTA: 5,              // E
    IV: 6,                 // F
    STOCK_PRICE: 7,        // G
    PRICE: 8,              // H
    BID: 9,                // I
    ASK: 10,               // J
    DIFF: 11,              // K
    VOLUME: 12,            // L
    OI: 13                 // M
  },


  LAST_RAW_COL: 13,        // M — everything A:M is written in one pass

  // Seed-row (row 2) config columns — DIFFERENT meaning from the output
  // columns above (COL.EXPIRY/STRIKE/DELTA/etc. describe the scan RESULTS
  // starting at FIRST_OUTPUT_ROW). Row 2 reuses columns C:G as a settings
  // row instead: Type, Delta threshold, MinExpiry, MaxExpiry, MinStrike —
  // read directly off this sheet now instead of the "Input" sheet.
  SEED_COL: {
    TYPE: 3,          // C
    DELTA: 4,         // D
    MIN_EXPIRY: 5,    // E
    MAX_EXPIRY: 6,    // F
    MIN_STRIKE: 7,    // G
    DELTA_FLOOR: 9,   // I — puts only: lowest |delta| allowed (blank = no floor)
    LOSS_BUDGET: 10,  // J — puts only: max loss % at a 10% drop (blank = 5%)
    TOP_N: 8          // H — how many top-OI contracts to keep PER EXPIRY (blank/invalid = TOP_N_PER_EXPIRY)
  },


  // Hedge/Growth block sits right after "# of days" (Q:W). The old Validation
  // Status column and scenario table that used to occupy Q:V were removed from
  // the sheet, so the block is no longer parked out at W:AC.
  HEDGE_GROWTH_FIRST_COL: 17, // Q  (Q Hedge, R Growth, S slippage, T-W metrics, X Overall)
  HEDGE_GROWTH_LAST_COL: 24,  // X (last = Overall top 3)
  ROW_HIGHLIGHT_LAST_COL: 16, // P — end of the main table; the block continues at Q


  // N:P (Net Price, Extra from current price, # of days) hold YOUR
  // formulas, not scanner output — but when a scan produces more rows
  // than the last one, those formulas need to be dragged down to cover
  // the new rows too. This auto-extends them: whatever formula is in the
  // lowest row that has one gets copied (with relative references
  // adjusted) down to the new last output row. It only ever extends
  // further, never shrinks/removes formulas from rows a shorter scan no
  // longer needs.
  TRAILING_FORMULA_FIRST_COL: 14, // N
  TRAILING_FORMULA_LAST_COL: 16,  // P


  RISK_FREE_RATE: 0.045,
  TOP_N_PER_EXPIRY: 2,       // default when DeepDive!H2 is blank/invalid (and for the DailyPipeline)
  TOP_N_MAX: 25,             // safety cap on DeepDive!H2
  EXTRINSIC_COL: 15,         // O — script overwrites your 'Extra from current price' formula with a per-row Extrinsic formula
  EXTRINSIC_HEADER: 'Extrinsic ($)',

  // O2 — "Last run" stamp, written after every successful Deep Dive scan.
  // Row 2 is the settings row and is never cleared by clearPreviousResults_.
  LAST_RUN_COL: 15,          // O

  // How many rows get background-highlighted after each scan, ranked by
  // highest Open Interest first and lowest Ask-Bid slippage as the
  // tiebreaker. No font color is used for this — see
  // highlightLeastSlippageRows_ below.
  LEAST_SLIPPAGE_HIGHLIGHT_COUNT: 3
};

// Background used for the best-rows highlight — a plain cell fill, not a
// font color, and not a native Sheets conditional-format rule, so it's
// fully under this script's control and gets reset every run.
var LEAST_SLIPPAGE_HIGHLIGHT_COLOR = '#fff2cc';

// Defaults applied to any BLANK seed-row cell (C2:G2) at run time — a
// value you've actually typed in yourself is always left alone. Pulled
// from this file's own long-documented example config. MaxExpiry is only
// ever applied when the resolved Type turns out to be 'P' (it's meaningless
// for calls, same as the rest of this file already treats it). See
// applyDeepDiveSeedDefaults_ below.
var DEEPDIVE_SEED_DEFAULTS = {
  type: 'C',
  delta: 0.7,
  minExpiry: 180,
  maxExpiry: 60,
  minStrike: 70
};




/**
 * ============================================================================
 * INPUT TAB LOOKUP
 * ============================================================================
 *
 * Finds the block in the "Input" sheet whose subheading (col A) matches
 * the active sheet's name, then reads the labeled rows below it (col A =
 * label, col B = value) until it hits a blank row or an unrecognized
 * label. Returns { type, delta, minExpiry, maxExpiry, minStrike }.
 * ============================================================================
 */
function getInputConfigForSheet_(activeSheetName) {


  var ss =
    SpreadsheetApp.getActiveSpreadsheet();


  var inputSheet =
    ss.getSheetByName(INPUT_SHEET_NAME);


  if (!inputSheet) {
    throw new Error(
      'No sheet named "' + INPUT_SHEET_NAME + '" was found.'
    );
  }


  var lastRow =
    inputSheet.getLastRow();


  var data =
    inputSheet
      .getRange(1, 1, lastRow, 2)
      .getValues();


  var blockStartRow = -1;


  for (var i = 0; i < data.length; i++) {


    var label =
      String(data[i][0]).trim().toLowerCase();


    if (label === activeSheetName.trim().toLowerCase()) {
      blockStartRow = i;
      break;
    }
  }


  if (blockStartRow === -1) {
    throw new Error(
      'No "' + activeSheetName + '" section found in "' +
      INPUT_SHEET_NAME +
      '" — column A needs a row that says exactly "' +
      activeSheetName + '".'
    );
  }


  var fieldMap = {
    'type': 'type',
    'delta': 'delta',
    'minexpiry': 'minExpiry',
    'maxexpiry': 'maxExpiry',
    'minstrike': 'minStrike'
  };


  var config = {};


  for (var r = blockStartRow + 1; r < data.length; r++) {


    var rawLabel =
      String(data[r][0]).trim();


    if (rawLabel === '') {
      break; // spacer row before next block
    }


    var key =
      fieldMap[rawLabel.toLowerCase().replace(/\s+/g, '')];


    if (!key) {
      break; // hit the next subheading
    }


    config[key] = data[r][1];
  }


  var required =
    ['type', 'delta', 'minExpiry', 'minStrike'];


  var missing =
    required.filter(function(k) {
      return config[k] === undefined || config[k] === '';
    });


  if (missing.length) {
    throw new Error(
      'The "' + activeSheetName + '" section in "' +
      INPUT_SHEET_NAME + '" is missing: ' + missing.join(', ')
    );
  }


  return config; // { type, delta, minExpiry, maxExpiry, minStrike }
}


/**
 * ============================================================================
 * SEED DEFAULTS (C2:G2) — fills in any BLANK Type/Delta/MinExpiry/
 * MaxExpiry/MinStrike cell with a sensible default, and writes it back so
 * it's visible and individually editable afterward. A cell that already
 * has a value (whether you set it deliberately or a previous run wrote
 * one) is never touched. MaxExpiry only gets defaulted once Type is known
 * to be 'P' — see DEEPDIVE_SEED_DEFAULTS above.
 * ============================================================================
 */
function applyDeepDiveSeedDefaults_(sheet, seedRow) {

  var typeCell = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.TYPE);
  var deltaCell = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.DELTA);
  var minExpiryCell = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MIN_EXPIRY);
  var maxExpiryCell = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MAX_EXPIRY);
  var minStrikeCell = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MIN_STRIKE);

  if (String(typeCell.getValue()).trim() === '') {
    typeCell.setValue(DEEPDIVE_SEED_DEFAULTS.type);
  }
  if (String(deltaCell.getValue()).trim() === '') {
    deltaCell.setValue(DEEPDIVE_SEED_DEFAULTS.delta);
  }
  if (String(minExpiryCell.getValue()).trim() === '') {
    minExpiryCell.setValue(DEEPDIVE_SEED_DEFAULTS.minExpiry);
  }
  if (String(minStrikeCell.getValue()).trim() === '') {
    minStrikeCell.setValue(DEEPDIVE_SEED_DEFAULTS.minStrike);
  }

  // MaxExpiry is meaningless for calls (same rule the rest of this file
  // already follows), so it's only defaulted once we know Type resolved
  // to 'P' — checked AFTER the Type default above may have just filled it.
  var resolvedType = parseOptionTypeLabel_(String(typeCell.getValue()));
  if (resolvedType === 'P' && String(maxExpiryCell.getValue()).trim() === '') {
    maxExpiryCell.setValue(DEEPDIVE_SEED_DEFAULTS.maxExpiry);
  }
}




/**
 * ============================================================================
 * MENU ENTRY POINT
 * ============================================================================
 * tickerOverride (optional): when provided (e.g. typed into the Mobile
 * Remote's DeepDive form), this is used instead of reading cell B2, and is
 * also written INTO B2 so the sheet reflects exactly what was scanned —
 * matching how the seed defaults get written back too. Leave it out (or
 * pass a blank string) to keep the existing desktop behavior of reading
 * whatever's already in B2.
 */
/**
 * ============================================================================
 * MENU ENTRY POINT
 * ============================================================================
 * tickerOverride (optional): when provided (e.g. typed into the Mobile
 * Remote's DeepDive form), this is used instead of reading cell B2, and is
 * also written INTO B2 so the sheet reflects exactly what was scanned —
 * matching how the seed defaults get written back too. Leave it out (or
 * pass a blank string) to keep the existing desktop behavior of reading
 * whatever's already in B2.
 */
/**
 * ============================================================================
 * DEBUG: RAW CHAIN FOR ONE EXPIRATION
 * ----------------------------------------------------------------------------
 * Shows Yahoo's RAW, unprocessed contract data for the first 5 calls of a
 * given ticker/expiration — bid, ask, impliedVolatility, openInterest,
 * volume, straight from the API response, before any of this project's
 * own filtering, Black-Scholes delta calculation, or formatting touches
 * it. Built to diagnose exactly why Delta/IV/Bid/Ask can come back
 * uniformly broken (e.g. Delta pinned at 1.00 for every strike) while
 * Open Interest stays correct — that pattern points at IV coming back as
 * zero/missing from Yahoo for that contract, which breaks the Black-
 * Scholes division; this tool lets you confirm that directly instead of
 * guessing from the sheet's processed output.
 * ============================================================================
 */
function debugFetchRawChainForExpiry() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SCAN_CONFIG.SHEET_NAME);
  const defaultTicker = sheet ? String(sheet.getRange(SCAN_CONFIG.SEED_ROW, SCAN_CONFIG.COL.TICKER).getValue()).trim().toUpperCase() : '';

  const tickerResp = ui.prompt('Debug: Raw Chain',
    'Ticker (blank = use DeepDive!B2, currently "' + defaultTicker + '"):', ui.ButtonSet.OK_CANCEL);
  if (tickerResp.getSelectedButton() !== ui.Button.OK) return;
  const ticker = (tickerResp.getResponseText().trim().toUpperCase() || defaultTicker);
  if (!ticker) { ui.alert('No ticker provided.'); return; }

  const expiryResp = ui.prompt('Debug: Raw Chain',
    'Expiration date for ' + ticker + ' (mm/dd/yyyy \u2014 doesn\'t need to be exact, ' +
    'picks the closest real listed date):', ui.ButtonSet.OK_CANCEL);
  if (expiryResp.getSelectedButton() !== ui.Button.OK) return;
  const expiryDate = new Date(expiryResp.getResponseText().trim());
  if (isNaN(expiryDate.getTime())) { ui.alert('Could not parse that date.'); return; }

  let session;
  try {
    session = getYahooSession_();
  } catch (e) {
    ui.alert('Could not establish a Yahoo session.\n\n' + e.message);
    return;
  }

  let chainRoot;
  try {
    chainRoot = fetchYahooOptionsRoot_(ticker, null, session);
  } catch (e) {
    ui.alert('Could not fetch the root chain for ' + ticker + '.\n\n' + e.message);
    return;
  }

  const allExpirations = chainRoot.expirationDates || [];
  if (!allExpirations.length) {
    ui.alert('No expirations found at all for ' + ticker + ' \u2014 it may have no listed options.');
    return;
  }

  const targetEpoch = Math.floor(expiryDate.getTime() / 1000);
  let bestMatch = allExpirations[0];
  let bestDiff = Math.abs(allExpirations[0] - targetEpoch);
  allExpirations.forEach(function (e) {
    const diff = Math.abs(e - targetEpoch);
    if (diff < bestDiff) { bestDiff = diff; bestMatch = e; }
  });

  let chainForDate;
  try {
    chainForDate = fetchYahooOptionsRoot_(ticker, bestMatch, session);
  } catch (e) {
    ui.alert('Could not fetch the chain for that expiration.\n\n' + e.message);
    return;
  }

  const calls = (chainForDate.calls || []).slice(0, 5);
  const underlyingPrice = chainForDate.quote && chainForDate.quote.regularMarketPrice;

  let output = 'Ticker: ' + ticker + '\n' +
    'Matched expiration: ' + new Date(bestMatch * 1000).toDateString() + ' (closest listed date to what you typed)\n' +
    'Underlying price: ' + underlyingPrice + '\n\n' +
    (calls.length ? 'First ' + calls.length + ' CALL contracts (raw, unprocessed):\n\n' : 'No call contracts returned for this expiration at all.\n');

  calls.forEach(function (c) {
    output += 'Strike $' + c.strike + ':\n' +
      '  bid: ' + c.bid + '  ask: ' + c.ask + '  lastPrice: ' + c.lastPrice + '\n' +
      '  impliedVolatility: ' + c.impliedVolatility + '\n' +
      '  openInterest: ' + c.openInterest + '  volume: ' + c.volume + '\n' +
      '  inTheMoney: ' + c.inTheMoney + '\n\n';
  });

  ui.alert('Debug: Raw Chain \u2014 ' + ticker, output, ui.ButtonSet.OK);
  logToSheet_('Debug Raw Chain (' + ticker + ', ' + new Date(bestMatch * 1000).toDateString() + '):\n' + output);
}


function runDeepDiveScan(tickerOverride) {

  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var sheet = SCAN_CONFIG.SHEET_NAME
    ? ss.getSheetByName(SCAN_CONFIG.SHEET_NAME)
    : ss.getActiveSheet();

  var ui = tryGetUi_();

  var seedRow = SCAN_CONFIG.SEED_ROW;

  var tickerCell = sheet.getRange(seedRow, SCAN_CONFIG.COL.TICKER);

  var ticker = (tickerOverride ? String(tickerOverride) : String(tickerCell.getValue()))
    .trim().toUpperCase();

  if (tickerOverride && ticker) {
    tickerCell.setValue(ticker);
  }

  // --------------------------------------------------------------------------
  // Validate ticker
  // --------------------------------------------------------------------------

  if (!ticker) {
    notify_(ui, 'Deep Dive Scan',
      'Row ' + seedRow +
      ' needs a Ticker in column B (or pass one in from the Mobile Remote).'
    );
    return;
  }

  // --------------------------------------------------------------------------
  // Fill in any blank settings (Type/Delta/MinExpiry/MaxExpiry/MinStrike)
  // with sensible defaults before reading them — see
  // applyDeepDiveSeedDefaults_ above. A value you've already set yourself
  // is always left alone.
  // --------------------------------------------------------------------------

  applyDeepDiveSeedDefaults_(sheet, seedRow);

  // --------------------------------------------------------------------------
  // Pull the rest of the config from THIS SHEET's own seed row (row 2,
  // columns C:G) instead of the "Input" sheet — Type/Delta/MinExpiry/
  // MaxExpiry/MinStrike, same 5 settings as before, just read locally now.
  // --------------------------------------------------------------------------

  var sheetName = sheet.getName();

  var inputConfig = {
    type: sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.TYPE).getValue(),
    delta: sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.DELTA).getValue(),
    minExpiry: sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MIN_EXPIRY).getValue(),
    maxExpiry: sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MAX_EXPIRY).getValue(),
    minStrike: sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.MIN_STRIKE).getValue()
  };

  var optionTypeRaw = String(inputConfig.type).trim();
  var deltaThreshold = Number(inputConfig.delta);

  if (!deltaThreshold || isNaN(deltaThreshold)) {
    notify_(ui, 'Deep Dive Scan',
      'Delta in row ' + seedRow + ' (column D) of "' + sheetName +
      '" needs to be numeric.'
    );
    return;
  }

  var optionType = parseOptionTypeLabel_(optionTypeRaw);

  if (!optionType) {
    notify_(ui, 'Deep Dive Scan',
      'Type in row ' + seedRow + ' (column C) of "' + sheetName + '" is "' +
      optionTypeRaw + '" — enter just "C" or "P".'
    );
    return;
  }

  // --------------------------------------------------------------------------
  // Expiry window (MinExpiry = min days out, MaxExpiry = max days out,
  // puts only) and strike floor/ceiling (MinStrike) — see header comment
  // for full explanation.
  // --------------------------------------------------------------------------

  var minDaysRaw = inputConfig.minExpiry;
  var minDays = Number(minDaysRaw);

  if (minDaysRaw === '' || minDaysRaw === undefined || isNaN(minDays)) {
    notify_(ui, 'Deep Dive Scan',
      'MinExpiry in row ' + seedRow + ' (column E) of "' + sheetName +
      '" needs a number of days out (e.g. 120 = only expirations ' +
      'more than 120 days from today).'
    );
    return;
  }

  var strikePercentRaw = inputConfig.minStrike;
  var strikePercent = parseFloat(String(strikePercentRaw).replace('%', '').trim());

  var maxDaysRaw = inputConfig.maxExpiry;
  var maxDays = (optionType === 'P') ? Number(maxDaysRaw) : null;
  if (optionType === 'P' && (maxDaysRaw === '' || maxDaysRaw === undefined || isNaN(maxDays) || maxDays <= 0)) {
    maxDays = null; // no ceiling, same as leaving it blank
  }

  SpreadsheetApp.getActiveSpreadsheet().toast('Fetching ' + ticker + ' expirations…', 'Scanner', 5);

  // --------------------------------------------------------------------------
  // Core scan — shared with the pipeline's auto-fill stage (see
  // DailyPipeline.gs). Everything from here through building resultRows
  // used to live inline in this function; it's now in
  // scanOptionChainCandidates_ below so both callers use identical logic.
  // Nothing about what this menu action does changed — same fetch, same
  // filters, same output.
  // --------------------------------------------------------------------------

  // Puts only: I2 = lowest |delta| allowed (D2 is the highest). Blank = no floor.
  var deltaFloor = 0;
  if (optionType === 'P') {
    var floorRaw = sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.DELTA_FLOOR).getValue();
    if (floorRaw !== '' && floorRaw != null && !isNaN(Number(floorRaw))) deltaFloor = Number(floorRaw);
    if (deltaFloor > deltaThreshold) {
      notify_(ui, 'Deep Dive Scan', 'For puts, I2 (lowest delta, ' + deltaFloor + ') must not be above D2 (highest delta, ' + deltaThreshold + ').');
      return;
    }
  }

  // H2 = how many top-OI contracts per expiry (3 -> top 3, 5 -> top 5).
  var topNRaw = Number(sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.TOP_N).getValue());
  var topN = (isFinite(topNRaw) && topNRaw >= 1)
    ? Math.min(Math.floor(topNRaw), SCAN_CONFIG.TOP_N_MAX)
    : SCAN_CONFIG.TOP_N_PER_EXPIRY;

  var scan = scanOptionChainCandidates_(ticker, optionType, deltaThreshold, minDays, maxDays, strikePercent, topN, optionType === 'P' ? 'max' : 'min', deltaFloor);

  if (scan.error) {
    notify_(ui, 'Deep Dive Scan', scan.error);
    return;
  }

  var underlyingPrice = scan.underlyingPrice;
  var scannedCount = scan.scannedCount;
  var skippedCount = scan.skippedCount;
  var futureExpirationsCount = scan.expirationsScanned;

  // --------------------------------------------------------------------------
  // IV formatting — sheet-specific (depends on THIS sheet's own IV column
  // number format), so it stays here rather than in the shared scan
  // function, which knows nothing about any particular sheet's formatting.
  // --------------------------------------------------------------------------

  var ivCellFormat = sheet.getRange(SCAN_CONFIG.FIRST_OUTPUT_ROW, SCAN_CONFIG.COL.IV).getNumberFormat();
  var ivColumnIsPercentFormatted = ivCellFormat.indexOf('%') !== -1;

  var boundsNote = '';
  if (!isNaN(strikePercent) && strikePercent > 0) {
    boundsNote += optionType === 'C'
      ? (' | Strike ≥ ' + strikePercent + '%')
      : (' | Strike ≤ +' + strikePercent + '%');
  }
  if (maxDays != null) {
    var maxExpiryDateForNote = new Date(Date.now() + maxDays * 24 * 3600 * 1000);
    boundsNote += ' | Expiry ≤ ' + maxExpiryDateForNote.toDateString();
  }

  if (scan.resultRows.length === 0) {
    notify_(ui, 'Deep Dive Scan',
      'Scanned ' + scannedCount + ' contracts across ' + futureExpirationsCount +
      ' expirations' + boundsNote + ' — none met the |Delta| ' + (optionType === 'P' ? ('between ' + deltaFloor + ' and ') : '>= ') + deltaThreshold + ' range.'
    );
    return;
  }

  // --------------------------------------------------------------------------
  // Convert scan.resultRows (candidate objects) into this sheet's exact
  // row-array format — unchanged from the original inline version.
  // --------------------------------------------------------------------------

  var resultRows = scan.resultRows.map(function (row) {
    return [
      0,                                            // Rank (filled in below)
      ticker,                                        // B
      new Date(row.expEpoch * 1000),                   // C — expEpoch is already correctly noon-anchored; the old +86400 (+1 day) adjustment here was a leftover from before the Cloud Function migration and was double-correcting, confirmed by tracing the exact math against a real observed bug (a Friday expiration landing on the following, nonexistent Saturday)
      formatStrikeLabel_(row.strike, optionType),      // D
      round2DeepDive_(row.delta),                       // E
      ivColumnIsPercentFormatted ? row.iv : (round2DeepDive_(row.iv * 100) + '%'), // F
      underlyingPrice,                                    // G
      round2DeepDive_(row.price),                          // H
      row.bid,                                              // I
      row.ask,                                               // J
      row.diff,                                               // K
      row.volume,                                              // L
      row.oi                                                    // M
    ];
  });

  // --------------------------------------------------------------------------
  // Rank
  // --------------------------------------------------------------------------

  resultRows.forEach(function(r, i) {
    r[0] = i + 1;
  });

  // --------------------------------------------------------------------------
  // Write
  // --------------------------------------------------------------------------

  writeResults_(sheet, resultRows);
  writeExtrinsicColumn_(sheet, SCAN_CONFIG.FIRST_OUTPUT_ROW, resultRows.length);
  var lossBudget = 0;
  if (optionType === 'P') {
    var lbRaw = Number(sheet.getRange(seedRow, SCAN_CONFIG.SEED_COL.LOSS_BUDGET).getValue());
    if (isFinite(lbRaw) && lbRaw > 0) lossBudget = lbRaw > 1 ? lbRaw / 100 : lbRaw;   // J2: 5 or 0.05 both mean 5%
  }
  writeHedgeGrowth_(sheet, SCAN_CONFIG.FIRST_OUTPUT_ROW, resultRows, scan.resultRows, optionType, underlyingPrice, lossBudget);
  stampLastRun_(sheet);

  var completionMessage =
    'Wrote ' + resultRows.length + ' rows across ' + futureExpirationsCount +
    ' expirations, top ' + topN + ' per expiry (' + scannedCount + ' contracts scanned, ' + skippedCount +
    ' skipped)' + boundsNote + '.';

  // A toast is the nicer interactive experience (non-blocking), so it's
  // kept for that case — but the summary is ALSO always logged so a
  // headless run (Mobile Remote) has something to read back afterward,
  // since a toast alone is invisible outside an open, interactive session.
  SpreadsheetApp.getActiveSpreadsheet().toast(completionMessage, 'Scanner', 8);

  logToSheet_('Deep Dive Scan (' + ticker + '): ' + completionMessage);
}


/**
 * ============================================================================
 * CORE SCAN (shared) — everything from resolving the expiry window through
 * building ranked per-expiry candidates, with NO sheet reads or writes at
 * all. Used by runDeepDiveScan() above (behaviorally unchanged, just now
 * delegating to this) and by DailyPipeline.gs's auto-fill stage, which
 * calls this directly with each tab's own settings instead of reading
 * DeepDive's shared config row.
 *
 * Returns either:
 *   { error: 'message' }  — never throws; caller decides how to report it
 *   { underlyingPrice, resultRows, scannedCount, skippedCount,
 *     expirationsScanned, error: null }
 *     where resultRows is a flat array of candidate objects (already
 *     filtered to the top TOP_N_PER_EXPIRY by Open Interest, per
 *     expiration, exactly as before) — NOT yet converted to any
 *     particular sheet's row-array format:
 *       { strike, delta, iv (raw fraction), bid, ask, diff, volume, oi,
 *         price, expEpoch }
 * ============================================================================
 */
/**
 * ============================================================================
 * CLOUD FUNCTION CHAIN SCAN
 * ----------------------------------------------------------------------------
 * Tries the shared Cloud Function first (same one Options_Validator.gs and
 * ResearchEngine.gs already use — getCloudFunctionUrl_/
 * getCloudFunctionSharedSecret_ are defined in ResearchEngine.gs and
 * shared globally across this project) for concurrent expiration
 * fetching. Returns null (triggering the caller's existing sequential
 * fallback) only for genuine INFRASTRUCTURE problems — not configured,
 * unreachable, bad response. A genuine, legitimate scan outcome from the
 * Cloud Function (including "no expirations found" — a real answer, not
 * a failure) is returned as-is, in the exact same shape
 * scanOptionChainCandidates_ itself returns, so the caller can't tell
 * the difference.
 * ========================================================================== */
function scanOptionChainViaCloudFunction_(ticker, optionType, deltaThreshold, minDays, maxDays, strikePercent, topN, deltaMode, deltaFloor) {
  const cloudFunctionUrl = getCloudFunctionUrl_();
  const sharedSecret = getCloudFunctionSharedSecret_();
  if (!cloudFunctionUrl || !sharedSecret) return null;

  let resp;
  try {
    resp = UrlFetchApp.fetch(cloudFunctionUrl, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        apiKey: sharedSecret,
        chainScan: { ticker: ticker, optionType: optionType, deltaThreshold: deltaThreshold, minDays: minDays, maxDays: maxDays, strikePercent: strikePercent, topN: topN, deltaMode: deltaMode, deltaFloor: deltaFloor }
      }),
      muteHttpExceptions: true
    });
  } catch (e) {
    logToSheet_('Cloud Function chain scan FAILED (network error) for ' + ticker + ' \u2014 falling back to sequential scan: ' + e);
    return null;
  }

  if (resp.getResponseCode() !== 200) {
    logToSheet_('Cloud Function chain scan FAILED (HTTP ' + resp.getResponseCode() + ') for ' + ticker + ' \u2014 falling back to sequential scan: ' +
      resp.getContentText().substring(0, 300));
    return null;
  }

  let json;
  try {
    json = JSON.parse(resp.getContentText());
  } catch (e) {
    logToSheet_('Cloud Function chain scan FAILED (unparseable response) for ' + ticker + ' \u2014 falling back to sequential scan: ' + e);
    return null;
  }

  if (json.chainScanError) {
    // A genuine, legitimate outcome (e.g. no expirations in the
    // requested window) — the real answer, not something to retry.
    logToSheet_('Cloud Function chain scan: ' + ticker + ' completed in ' + json.elapsedMs + 'ms \u2014 ' + json.chainScanError);
    return { error: json.chainScanError };
  }

  const result = json.chainScanResult;
  if (!result) {
    logToSheet_('Cloud Function chain scan FAILED (empty response) for ' + ticker + ' \u2014 falling back to sequential scan.');
    return null;
  }

  logToSheet_('Cloud Function chain scan: ' + ticker + ' \u2014 ' + result.expirationsScanned + ' expirations, ' +
    result.scannedCount + ' contracts scanned, ' + result.resultRows.length + ' candidates found, in ' + json.elapsedMs + 'ms.');

  return {
    underlyingPrice: result.underlyingPrice,
    resultRows: result.resultRows,
    scannedCount: result.scannedCount,
    skippedCount: result.skippedCount,
    expirationsScanned: result.expirationsScanned,
    // true only if the deployed Cloud Function echoes topN back (i.e. it applied it).
    topNHonored: result.topN === topN,
    deltaModeHonored: result.deltaMode === deltaMode && (result.deltaFloor || 0) === (deltaFloor || 0),
    error: null
  };
}

// deltaMode: 'min' (default) keeps |delta| >= threshold; 'max' keeps |delta| <= threshold.
// Only Deep Dive passes 'max' (for puts); DailyPipeline omits it and is unchanged.
function scanOptionChainCandidates_(ticker, optionType, deltaThreshold, minDays, maxDays, strikePercent, topN, deltaMode, deltaFloor) {
  deltaFloor = Number(deltaFloor) > 0 ? Number(deltaFloor) : 0;
  deltaMode = (deltaMode === 'max') ? 'max' : 'min';
  var keepN = (topN && topN >= 1) ? Math.floor(topN) : SCAN_CONFIG.TOP_N_PER_EXPIRY;

  // Cloud Function attempt first — fetches every matching expiration
  // concurrently instead of the sequential forEach loop below, which is
  // what makes a scan with many listed expirations slow today. Fails
  // soft: not configured, unreachable, or errors out for any reason, and
  // this just falls through to the original sequential logic unchanged.
  // The Cloud Function does its own per-expiry top-N cut. An older deployed
  // version always keeps 2 and never echoes topN, so for N > 2 its rows are
  // unusable — fall through to the sequential scan below in that case.
  var cloudResult = scanOptionChainViaCloudFunction_(ticker, optionType, deltaThreshold, minDays, maxDays, strikePercent, keepN, deltaMode, deltaFloor);
  if (cloudResult && (cloudResult.error || ((keepN <= SCAN_CONFIG.TOP_N_PER_EXPIRY || cloudResult.topNHonored) && (deltaMode !== 'max' || cloudResult.deltaModeHonored)))) return cloudResult;
  if (cloudResult) logToSheet_('Cloud Function ignored topN=' + keepN + ' / deltaMode=' + deltaMode + ' (older deploy) \u2014 using the slower sequential scan.');

  var seedExpiry = new Date(Date.now() + minDays * 24 * 3600 * 1000);
  var hasStrikeBound = !isNaN(strikePercent) && strikePercent > 0;
  var maxExpiryDate = (optionType === 'P' && maxDays != null) ? new Date(Date.now() + maxDays * 24 * 3600 * 1000) : null;

  var session;
  try {
    session = getYahooSession_();
  } catch (e) {
    return { error: 'Could not establish a Yahoo Finance session.\n\n' + e.message };
  }

  var chainRoot;
  try {
    chainRoot = fetchYahooOptionsRoot_(ticker, null, session);
  } catch (e) {
    return { error: 'Could not fetch data for ' + ticker + ' from Yahoo Finance.\n\n' + e.message };
  }

  var underlyingPrice = chainRoot.quote && chainRoot.quote.regularMarketPrice;
  if (!underlyingPrice) {
    return { error: 'Yahoo returned no current price for ' + ticker + ' — aborting so nothing bad gets written.' };
  }

  var dividendYield = (chainRoot.quote && (chainRoot.quote.trailingAnnualDividendYield || chainRoot.quote.dividendYield)) || 0;

  var allExpirations = chainRoot.expirationDates || [];
  var seedEpoch = Math.floor(seedExpiry.getTime() / 1000);
  var maxExpiryEpoch = maxExpiryDate ? Math.floor(maxExpiryDate.getTime() / 1000) : null;

  var futureExpirations = allExpirations
    .filter(function (e) {
      if (e <= seedEpoch) return false;
      if (maxExpiryEpoch != null && e > maxExpiryEpoch) return false;
      return true;
    })
    .sort(function (a, b) { return a - b; });

  if (futureExpirations.length === 0) {
    return {
      error: 'No expirations found ' +
        (maxExpiryEpoch != null
          ? ('between ' + seedExpiry.toDateString() + ' and ' + maxExpiryDate.toDateString())
          : ('after ' + seedExpiry.toDateString())) +
        ' for ' + ticker + '.'
    };
  }

  var nowSeconds = Date.now() / 1000;
  var resultRows = [];
  var scannedCount = 0;
  var skippedCount = 0;

  var scanStart = Date.now();
  var timeBudgetHit = false;

  futureExpirations.forEach(function (expEpoch) {
    // Apps Script hard-stops at 6 min; stop fetching at ~4.5 min and write what we have.
    if (Date.now() - scanStart > 270000) { timeBudgetHit = true; return; }
    var chainForDate;
    try {
      chainForDate = fetchYahooOptionsRoot_(ticker, expEpoch, session);
    } catch (e) {
      skippedCount++;
      return;
    }

    var contracts = optionType === 'C' ? chainForDate.calls : chainForDate.puts;
    if (!contracts || contracts.length === 0) return;

    var candidates = [];

    contracts.forEach(function (c) {
      scannedCount++;
      var iv = c.impliedVolatility;
      if (!iv || iv <= 0) { skippedCount++; return; }

      var T = (expEpoch - nowSeconds) / (365 * 24 * 3600);
      if (T <= 0) { skippedCount++; return; }

      if (hasStrikeBound) {
        if (optionType === 'C') {
          var minStrikeAllowed = underlyingPrice * (strikePercent / 100);
          if (c.strike < minStrikeAllowed) { skippedCount++; return; }
        } else {
          var maxStrikeAllowed = underlyingPrice * (1 + strikePercent / 100);
          if (c.strike > maxStrikeAllowed) { skippedCount++; return; }
        }
      }

      var delta = blackScholesDeltaDeepDive_(underlyingPrice, c.strike, T, SCAN_CONFIG.RISK_FREE_RATE, dividendYield, iv, optionType);

      if (deltaMode === 'max' ? (Math.abs(delta) <= deltaThreshold && Math.abs(delta) >= deltaFloor) : Math.abs(delta) >= deltaThreshold) {
        var bid = (c.bid != null && !isNaN(c.bid)) ? c.bid : null;
        var ask = (c.ask != null && !isNaN(c.ask)) ? c.ask : null;
        var price = (bid != null && ask != null) ? (bid + ask) / 2 : (c.lastPrice || 0);
        var diff = (bid != null && ask != null) ? round2DeepDive_(ask - bid) : null;
        var volume = (c.volume != null && !isNaN(c.volume) && c.volume >= 0) ? c.volume : 0;

        candidates.push({
          strike: c.strike,
          delta: delta,
          iv: iv,
          bid: bid != null ? round2DeepDive_(bid) : null,
          ask: ask != null ? round2DeepDive_(ask) : null,
          diff: diff,
          volume: volume,
          oi: c.openInterest || 0,
          price: price,
          expEpoch: expEpoch
        });
      }
    });

    if (candidates.length === 0) return;

    candidates.sort(function (a, b) { return b.oi - a.oi; });
    var top = candidates.slice(0, keepN);
    top.forEach(function (row) { resultRows.push(row); });
  });

  if (timeBudgetHit) logToSheet_('Deep Dive scan hit the time budget \u2014 later expirations were skipped. Raise MinExpiry or lower MaxExpiry to shrink the window.');

  return {
    underlyingPrice: underlyingPrice,
    resultRows: resultRows,
    scannedCount: scannedCount,
    skippedCount: skippedCount,
    expirationsScanned: futureExpirations.length,
    error: null
  };
}



/**
 * ============================================================================
 * WRITE RESULTS
 * ============================================================================
 *
 * Writes A:M in a single pass (Rank through Open Interest). N onward is
 * never touched except to auto-extend YOUR existing formulas down to cover
 * any new rows this scan added. S:U are cleared and left empty.
 * ============================================================================
 */
function writeResults_(sheet, resultRows) {


  var firstRow =
    SCAN_CONFIG.FIRST_OUTPUT_ROW;


  var numberOfRows =
    resultRows.length;


  var lastOutputRow =
    firstRow + numberOfRows - 1;




  // --------------------------------------------------------------------------
  // Clear previous scanner output
  // --------------------------------------------------------------------------


  clearPreviousResults_(
    sheet,
    firstRow
  );




  // --------------------------------------------------------------------------
  // Write A:M
  // --------------------------------------------------------------------------


  sheet
    .getRange(
      firstRow,
      SCAN_CONFIG.COL.RANK,
      numberOfRows,
      SCAN_CONFIG.LAST_RAW_COL
    )
    .setValues(resultRows);




  // --------------------------------------------------------------------------
  // Number formatting
  // --------------------------------------------------------------------------


  sheet
    .getRange(
      firstRow,
      SCAN_CONFIG.COL.EXPIRY,
      numberOfRows,
      1
    )
    .setNumberFormat('mmm d, yyyy');




  // --------------------------------------------------------------------------
  // Reconcile N:P formulas with the new output size — extend down if this
  // scan grew, trim the excess if it shrank.
  // --------------------------------------------------------------------------


  reconcileTrailingFormulas_(
    sheet,
    firstRow,
    lastOutputRow,
    SCAN_CONFIG.TRAILING_FORMULA_FIRST_COL,
    SCAN_CONFIG.TRAILING_FORMULA_LAST_COL
  );




  // --------------------------------------------------------------------------
  // Highlight the LEAST_SLIPPAGE_HIGHLIGHT_COUNT best rows this scan —
  // background only, no font color logic at all.
  // --------------------------------------------------------------------------

  highlightLeastSlippageRows_(
    sheet,
    firstRow,
    resultRows
  );
}




var HEDGE_GROWTH_CONFIG = {
  HORIZON_DAYS: 30,                       // scenarios are priced this many days out (or at expiry if sooner)
  MAX_SPREAD_PCT: 3,                      // rows with slippage (half of ask-bid, / mid) above this % are listed but never ranked
  HEDGE_SCENARIOS: [-0.20, -0.10, -0.05, 0, 0.05, 0.10],  // stock move over the horizon (shown: worst case)
  HEDGE_DROP: -0.10,                      // the stock drop the loss budget applies to
  HEDGE_LOSS_BUDGET: 0.05,                // default: max net loss (% of position) at HEDGE_DROP; override in DeepDive!J2
  GROWTH_UP: 0.10,                        // reward scenario
  GROWTH_DOWN: -0.10,                     // risk scenario
  MAX_EXT_PER_YEAR: 0.15,                 // calls: extrinsic as % of stock, annualised, above this = flagged
  IV_DOWN_BUMP: 2,                        // stock -10% -> IV +20% (relative); crashes lift IV
  IV_UP_DROP: 1,                          // stock +10% -> IV -10%
  HEDGE_COLOR: '#d2b48c',                 // light brown  (per-expiry #1, puts)
  GROWTH_COLOR: '#b6d7a8',                // light green  (per-expiry #1, calls)
  OVERALL_COLORS: ['#00ff00', '#ffff00', '#b6d7a8']  // overall #1 bright green, #2 yellow, #3 light green
};

// Black-Scholes price (no dividend; T in years). T<=0 -> intrinsic.
function bsPriceDeepDive_(S, K, T, r, sigma, optionType) {
  if (!(T > 0) || !(sigma > 0)) return optionType === 'C' ? Math.max(S - K, 0) : Math.max(K - S, 0);
  var d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
  var d2 = d1 - sigma * Math.sqrt(T);
  var disc = K * Math.exp(-r * T);
  return optionType === 'C'
    ? S * normalCdf_(d1) - disc * normalCdf_(d2)
    : disc * normalCdf_(-d2) - S * normalCdf_(-d1);
}

// Option value after the stock moves `ret` over the horizon (IV shifts with the move).
function scenarioOptionValue_(S, K, dte, iv, ret, optionType) {
  var cfg = HEDGE_GROWTH_CONFIG;
  var h = Math.min(cfg.HORIZON_DAYS, dte);
  var ivN = Math.max(0.05, iv * (ret < 0 ? 1 + cfg.IV_DOWN_BUMP * -ret : 1 - cfg.IV_UP_DROP * ret));
  return bsPriceDeepDive_(S * (1 + ret), K, (dte - h) / 365, SCAN_CONFIG.RISK_FREE_RATE, ivN, optionType);
}

/**
 * HEDGE (puts) / GROWTH (calls) — W:AC block, ranked WITHIN EACH EXPIRY
 * (top 3 per expiry; each expiry's #1 Price cell is coloured: light brown for
 * hedge, light green for growth). Rows with spread > MAX_SPREAD_PCT are
 * shown but never ranked. Both use Black-Scholes repricing HORIZON_DAYS out
 * (IV shifts with the move), so they are model estimates, not quotes.
 *
 *  HEDGE — LOSS BUDGET. Per share held + 1 put. Net(-10%) = stock move +
 *    put gain/loss, as % of the stock. Keep puts with Net(-10%) >= -budget
 *    (budget = DeepDive!J2, default 5%) and rank the CHEAPEST first, i.e.
 *    the smallest loss if the stock goes nowhere (Net flat). If no put in
 *    an expiry fits the budget, the closest ones are ranked and labelled
 *    "(over budget)".
 *  GROWTH — REWARD vs RISK. Ratio = call return at +10% / call loss at
 *    -10% (payoff asymmetry), best first. Calls whose extrinsic exceeds
 *    MAX_EXT_PER_YEAR of the stock per year are ranked after those that
 *    pass, and labelled "(high extrinsic)" if they have to be used.
 * Pure in-memory math, one setValues + formats; no API calls.
 */
function writeHedgeGrowth_(sheet, firstRow, resultRows, candidates, optionType, S, lossBudget) {
  var cfg = HEDGE_GROWTH_CONFIG;
  var isPut = optionType === 'P';
  var c0 = SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL;       // W
  var n = resultRows.length;
  var budget = (lossBudget > 0) ? lossBudget : cfg.HEDGE_LOSS_BUDGET;

  // The sheet may have been trimmed to fewer columns — add what the block needs.
  var needCols = SCAN_CONFIG.HEDGE_GROWTH_LAST_COL;
  if (sheet.getMaxColumns() < needCols) sheet.insertColumnsAfter(sheet.getMaxColumns(), needCols - sheet.getMaxColumns());

  var headers = isPut
    ? ['Hedge', 'Growth', 'Slippage % (½ spread)', 'Net -10% (stock+put)', 'Net flat (carry)', 'Net +10% (upside kept)', 'Worst case %', 'Overall top 3']
    : ['Hedge', 'Growth', 'Slippage % (½ spread)', 'Return +10%', 'Return -10%', 'Reward / risk', 'Extrinsic % of stock / yr', 'Overall top 3'];
  sheet.getRange(1, c0, 1, headers.length).setValues([headers]);

  var out = [];
  var items = [];   // rankable rows
  for (var i = 0; i < n; i++) {
    var cand = candidates && candidates[i];
    var K = parseFloat(String(resultRows[i][3]).replace(/[^0-9.]/g, ''));
    var price = Number(resultRows[i][7]);
    var iv = cand ? Number(cand.iv) : NaN;
    var expiry = resultRows[i][2];
    var dte = Math.max((expiry instanceof Date ? expiry.getTime() - Date.now() : 0) / 86400000, 1);
    var spread = resultRows[i][10];
    // Slippage = what you give up filling at the bid/ask instead of the mid = HALF the spread.
    var spreadPct = (price > 0 && spread !== null && spread !== '' && !isNaN(Number(spread))) ? Number(spread) / 2 / price : null;

    if (isNaN(K) || !(price > 0) || !(iv > 0)) { out.push(['', '', spreadPct, '', '', '', '', '']); continue; }

    var gateOk = spreadPct !== null && spreadPct * 100 <= cfg.MAX_SPREAD_PCT;
    var exp = (expiry instanceof Date) ? expiry.getTime() : String(expiry);
    var item = { idx: i, exp: exp, gateOk: gateOk };

    if (isPut) {
      var netAt = function (ret) { return ((S * ret) + (scenarioOptionValue_(S, K, dte, iv, ret, 'P') - price)) / S; };
      var net10 = netAt(cfg.HEDGE_DROP), flat = netAt(0), up10 = netAt(0.10);
      var worst = Math.min.apply(null, cfg.HEDGE_SCENARIOS.map(netAt));
      item.inBudget = net10 >= -budget;
      item.net10 = net10; item.flat = flat;
      out.push(['', '', spreadPct, net10, flat, up10, worst, '']);
    } else {
      var up = scenarioOptionValue_(S, K, dte, iv, cfg.GROWTH_UP, 'C') / price - 1;
      var down = scenarioOptionValue_(S, K, dte, iv, cfg.GROWTH_DOWN, 'C') / price - 1;
      var ratio = up / Math.max(-down, 0.01);
      var extYear = (Math.max(price - Math.max(S - K, 0), 0) / S) * (365 / dte);
      item.ratio = ratio;
      item.extOk = extYear <= cfg.MAX_EXT_PER_YEAR;
      out.push(['', '', spreadPct, up, down, ratio, extYear, '']);
    }
    if (gateOk) items.push(item);
  }

  // One ranking rule for any group of rows (a single expiry, or the whole scan).
  function rankGroup(grp) {
    var pass, tag = '';
    if (isPut) {
      pass = grp.filter(function (x) { return x.inBudget; });
      if (pass.length) {
        pass.sort(function (a, b) { return (b.flat - a.flat) || (b.net10 - a.net10); }); // cheapest carry first
      } else {
        pass = grp.slice().sort(function (a, b) { return b.net10 - a.net10; });          // closest to the budget
        tag = ' (over budget)';
      }
    } else {
      pass = grp.filter(function (x) { return x.extOk; });
      if (!pass.length) { pass = grp.slice(); tag = ' (high extrinsic)'; }
      pass.sort(function (a, b) { return b.ratio - a.ratio; });
    }
    return { list: pass, tag: tag };
  }

  var byExpiry = {};
  items.forEach(function (x) { (byExpiry[x.exp] = byExpiry[x.exp] || []).push(x); });
  var labelCol = isPut ? 0 : 1;
  var base = ['Best', '2nd best', '3rd best'];
  var winners = [];
  Object.keys(byExpiry).forEach(function (k) {
    var r = rankGroup(byExpiry[k]);
    r.list.slice(0, 3).forEach(function (x, rank) { out[x.idx][labelCol] = base[rank] + r.tag; });
    winners.push(r.list[0]);
  });

  // Overall top 3 across ALL expiries in this scan (column X + Price colours).
  var overall = items.length ? rankGroup(items) : { list: [], tag: '' };
  var overallTop = overall.list.slice(0, 3);
  overallTop.forEach(function (x, rank) { out[x.idx][7] = '#' + (rank + 1) + ' overall' + overall.tag; });

  sheet.getRange(firstRow, c0, n, 8).setValues(out);
  sheet.getRange(firstRow, c0 + 2, n, 5).setNumberFormat('0.0%');
  if (!isPut) sheet.getRange(firstRow, c0 + 5, n, 1).setNumberFormat('0.00"x"');

  if (winners.length) {
    sheet.getRangeList(winners.map(function (w) {
      return sheet.getRange(firstRow + w.idx, SCAN_CONFIG.COL.PRICE).getA1Notation();
    })).setBackground(isPut ? cfg.HEDGE_COLOR : cfg.GROWTH_COLOR);
    // Overall colours go on last so they win over the per-expiry colour on the same cell.
    overallTop.forEach(function (x, rank) {
      sheet.getRange(firstRow + x.idx, SCAN_CONFIG.COL.PRICE).setBackground(cfg.OVERALL_COLORS[rank]);
    });
  } else {
    logToSheet_('Hedge/Growth: no row passed the ' + cfg.MAX_SPREAD_PCT + '% slippage gate (half-spread / mid), so nothing was ranked.');
  }
}


/**
 * Overwrites column O (your old "Extra from current price") with an
 * Extrinsic formula for every output row, then sets the header.
 * Extrinsic = option price (H, the bid/ask mid) - intrinsic value, where
 * intrinsic = max(S-K,0) for a call, max(K-S,0) for a put. Call/put comes
 * from the strike label's last letter (D, e.g. "$600C"), so it is right
 * per row and no longer depends on $C$2. One setFormulas call, no API calls.
 * Applied after reconcileTrailingFormulas_ so trimmed/extended rows agree.
 */
function writeExtrinsicColumn_(sheet, firstRow, numberOfRows) {
  var col = SCAN_CONFIG.EXTRINSIC_COL;
  var formulas = [];
  for (var i = 0; i < numberOfRows; i++) {
    var r = firstRow + i;
    var k = 'VALUE(SUBSTITUTE(LEFT(D' + r + ',LEN(D' + r + ')-1),"$",""))';
    formulas.push(['=IF(M' + r + '="","",ROUND(H' + r + '-MAX(IF(RIGHT(D' + r + ',1)="C",G' + r + '-' + k + ',' + k + '-G' + r + '),0),2))']);
  }
  sheet.getRange(firstRow, col, numberOfRows, 1).setFormulas(formulas).setNumberFormat('$#,##0.00');
  var hdr = sheet.getRange(1, col);
  if (hdr.getValue() !== SCAN_CONFIG.EXTRINSIC_HEADER) hdr.setValue(SCAN_CONFIG.EXTRINSIC_HEADER);
}


/**
 * ============================================================================
 * HIGHLIGHT BEST ROWS (highest OI, then lowest slippage)
 * ============================================================================
 *
 * No font color involved anywhere — this is a plain cell BACKGROUND fill
 * (A:M) on whichever LEAST_SLIPPAGE_HIGHLIGHT_COUNT rows rank best this
 * scan. Ranking priority:
 *
 *   1. Highest Open Interest (M) wins.
 *   2. Lowest Ask-Bid diff/slippage (K) breaks ties.
 *
 * Rows with no diff (missing bid/ask) are never eligible — a null diff
 * isn't "zero slippage," it's "unknown," so it's excluded rather than
 * treated as the best case.
 *
 * clearPreviousResults_ (called earlier, inside writeResults_) already
 * resets the background on the whole A:M output range before this runs,
 * so a row that WAS highlighted last scan but isn't this time never keeps
 * a stale fill — this only ever adds fresh highlights to a clean slate.
 * ============================================================================
 */
function highlightLeastSlippageRows_(sheet, firstRow, resultRows) {

  // ONE row per expiry: the contract with the highest Open Interest
  // (tie-break: lowest ask-bid diff), highlighted from column A through the
  // last header column. N expiries -> N highlighted rows.
  var expiryIdx = SCAN_CONFIG.COL.EXPIRY - 1;
  var diffIdx = SCAN_CONFIG.COL.DIFF - 1;
  var oiIdx = SCAN_CONFIG.COL.OI - 1;

  var best = {};
  resultRows.forEach(function (row, i) {
    var key = (row[expiryIdx] instanceof Date) ? row[expiryIdx].getTime() : String(row[expiryIdx]);
    var oi = row[oiIdx] || 0;
    var diff = (row[diffIdx] != null && !isNaN(row[diffIdx])) ? row[diffIdx] : Infinity;
    var cur = best[key];
    if (!cur || oi > cur.oi || (oi === cur.oi && diff < cur.diff)) {
      best[key] = { sheetRow: firstRow + i, oi: oi, diff: diff };
    }
  });

  var a1s = [];
  Object.keys(best).forEach(function (k) {
    var r = best[k].sheetRow;
    a1s.push(sheet.getRange(r, 1, 1, SCAN_CONFIG.ROW_HIGHLIGHT_LAST_COL).getA1Notation());
    a1s.push(sheet.getRange(r, SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL, 1, SCAN_CONFIG.HEDGE_GROWTH_LAST_COL - SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL + 1).getA1Notation());
  });
  if (a1s.length) sheet.getRangeList(a1s).setBackground(LEAST_SLIPPAGE_HIGHLIGHT_COLOR);

  // Extrinsic (col O) in red on each highlighted row.
  var redCells = Object.keys(best).map(function (k) {
    return sheet.getRange(best[k].sheetRow, SCAN_CONFIG.EXTRINSIC_COL).getA1Notation();
  });
  if (redCells.length) sheet.getRangeList(redCells).setFontColor('#ff0000');

  // Lowest Net Price (col N) per expiry -> bright green. Same math as the
  // sheet's Net Price formula: call = Price + Strike, put = Price - Strike.
  var strikeIdx = SCAN_CONFIG.COL.STRIKE - 1;
  var priceIdx = SCAN_CONFIG.COL.PRICE - 1;
  var lowNet = {};
  resultRows.forEach(function (row, i) {
    var label = String(row[strikeIdx]);
    var k = parseFloat(label.replace(/[^0-9.]/g, ''));
    var price = Number(row[priceIdx]);
    if (isNaN(k) || isNaN(price)) return;
    var net = /C$/i.test(label) ? price + k : price - k;
    var key = (row[expiryIdx] instanceof Date) ? row[expiryIdx].getTime() : String(row[expiryIdx]);
    if (!lowNet[key] || net < lowNet[key].net) lowNet[key] = { sheetRow: firstRow + i, net: net };
  });
  var greenCells = Object.keys(lowNet).map(function (k) {
    return sheet.getRange(lowNet[k].sheetRow, SCAN_CONFIG.TRAILING_FORMULA_FIRST_COL).getA1Notation();
  });
  if (greenCells.length) sheet.getRangeList(greenCells).setBackground('#00ff00');
}


// The two row-highlight blocks: A:Q (main table) and W:AC (hedge/growth block);
// the S:V gap holds your own scenario table and is never coloured.
function getHighlightRanges_(sheet, firstRow, rowCount) {
  return sheet.getRangeList([
    sheet.getRange(firstRow, 1, rowCount, SCAN_CONFIG.ROW_HIGHLIGHT_LAST_COL).getA1Notation(),
    sheet.getRange(firstRow, SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL, rowCount,
      SCAN_CONFIG.HEDGE_GROWTH_LAST_COL - SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL + 1).getA1Notation()
  ]);
}




/**
 * ============================================================================
 * RECONCILE TRAILING FORMULAS (N:P)
 * ============================================================================
 *
 * N:P hold YOUR formulas (Net Price, Extra from current price, # of days),
 * not scanner output — this reconciles how far those formulas reach with
 * how many rows THIS scan actually produced:
 *
 *   - GREW:   the previous scan's formulas didn't reach far enough down for
 *             the new rows -> the lowest existing N:P formula is copied
 *             down (via R1C1, so relative references adjust automatically,
 *             same as dragging the fill handle) through the new last row.
 *   - SHRANK: the previous scan's formulas reach further down than this
 *             scan's output does -> the excess below the new last row is
 *             cleared, so you're not left with formulas referencing rows
 *             whose A:M data no longer exists.
 *   - SAME:   nothing to do.
 *
 * Either way, this only ever touches rows from firstOutputRow downward —
 * it never looks above the scanner's own output area.
 * ============================================================================
 */
function reconcileTrailingFormulas_(
  sheet,
  firstOutputRow,
  newLastRow,
  colStart,
  colEnd
) {


  var colCount =
    colEnd - colStart + 1;


  var sheetLastRow =
    sheet.getLastRow();


  var scanFrom =
    Math.max(sheetLastRow, newLastRow);




  // Find the lowest row at/above scanFrom that currently has a formula
  // in N:P — this reflects the PREVIOUS scan's extent, since N:P aren't
  // touched by clearPreviousResults_ before this function runs.
  var lastFormulaRow = null;


  for (var r = scanFrom; r >= firstOutputRow; r--) {


    var formulasHere =
      sheet
        .getRange(r, colStart, 1, colCount)
        .getFormulas()[0];


    var hasFormulaHere =
      formulasHere.some(function(f) {
        return f && String(f).trim() !== '';
      });


    if (hasFormulaHere) {
      lastFormulaRow = r;
      break;
    }
  }




  // N:P has never had a formula at all — nothing to extend or trim.
  if (lastFormulaRow === null) {
    return;
  }




  // --------------------------------------------------------------------
  // SHRANK: previous formulas reach further than this scan's output —
  // clear the excess below the new last row.
  // --------------------------------------------------------------------


  if (lastFormulaRow > newLastRow) {


    var excessRowCount =
      lastFormulaRow - newLastRow;


    sheet
      .getRange(
        newLastRow + 1,
        colStart,
        excessRowCount,
        colCount
      )
      .clearContent();


    return;
  }




  // --------------------------------------------------------------------
  // SAME: already reaches exactly the new output — nothing to do.
  // --------------------------------------------------------------------


  if (lastFormulaRow === newLastRow) {
    return;
  }




  // --------------------------------------------------------------------
  // GREW: extend the lowest existing formula down to the new last row.
  // --------------------------------------------------------------------


  var masterFormulasR1C1 =
    sheet
      .getRange(lastFormulaRow, colStart, 1, colCount)
      .getFormulasR1C1()[0];


  var hasAnyFormula =
    masterFormulasR1C1.some(function(f) {
      return f && String(f).trim() !== '';
    });


  if (!hasAnyFormula) {
    return;
  }




  var rowsToFill =
    newLastRow - lastFormulaRow;


  var formulaBlock = [];


  for (var i = 0; i < rowsToFill; i++) {
    formulaBlock.push(masterFormulasR1C1.slice());
  }




  sheet
    .getRange(
      lastFormulaRow + 1,
      colStart,
      rowsToFill,
      colCount
    )
    .setFormulasR1C1(formulaBlock);
}




/**
 * ============================================================================
 * CLEAR PREVIOUS RESULTS
 * ============================================================================
 *
 * Clears:
 *   A:M  — this scanner's own output
 *   S:U  — no longer used by this scanner at all; cleared so nothing
 *          left over from an older version lingers
 *
 * Does NOT touch N:R — those are populated by whatever you already have
 * set up there (Net Price, Extra from current price, # of days, Next
 * Catalyst, Date, etc.).
 * ============================================================================
 */
/**
 * Writes the last-run time (US Eastern, e.g. "12/1 1:24 PM ET") into
 * DeepDive!O2, replacing the leftover row-2 formula that was sitting there.
 * Plain text so Sheets doesn't reformat it as a date. Never throws — a failed
 * stamp must not fail an otherwise good scan. One extra cell write per scan
 * (negligible runtime).
 */
function stampLastRun_(sheet) {
  try {
    // Explicit US Eastern time — this spreadsheet's own time zone is GMT, so
    // getSpreadsheetTimeZone() would have stamped GMT.
    var tz = 'America/New_York';
    var now = new Date();
    // Short text so it fits column O (80px) without being cut off; full
    // timestamp goes in the cell note (hover the corner mark).
    var shortStamp = Utilities.formatDate(now, tz, 'M/d h:mm a') + ' ET';
    var fullStamp = 'Last run: ' + Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm:ss z');
    sheet.getRange(SCAN_CONFIG.SEED_ROW, SCAN_CONFIG.LAST_RUN_COL)
      .setNumberFormat('@')
      .setValue(shortStamp)
      .setFontSize(8)
      .setHorizontalAlignment('center')
      .setNote(fullStamp);
  } catch (e) {
    // intentionally swallowed — see above
  }
}


function clearPreviousResults_(
  sheet,
  firstRow
) {


  var lastRow =
    sheet.getLastRow();


  if (lastRow < firstRow) {
    return;
  }




  var rowCount =
    lastRow - firstRow + 1;




  // A:M content; background reset runs through the last header column so
  // the full-width expiry highlight from the previous scan is wiped too.
  sheet.getRange(firstRow, 1, rowCount, SCAN_CONFIG.LAST_RAW_COL).clearContent();
  getHighlightRanges_(sheet, firstRow, rowCount)
    .setBackground(null)  // resets any prior highlight — see highlightLeastSlippageRows_
    .setFontColor(null);  // this script never sets font color for any reason — kept explicitly reset to default




  // Q:W (Hedge / Growth block) — wiped every scan, then rewritten. Clipped to
  // the sheet's real width in case columns were trimmed.
  var blockFirst = SCAN_CONFIG.HEDGE_GROWTH_FIRST_COL;
  var blockLast = Math.min(SCAN_CONFIG.HEDGE_GROWTH_LAST_COL, sheet.getMaxColumns());
  if (blockLast >= blockFirst) {
    sheet.getRange(firstRow, blockFirst, rowCount, blockLast - blockFirst + 1).clearContent();
  }




  // --------------------------------------------------------------------------
  // N:R intentionally NOT touched.
  // --------------------------------------------------------------------------
}




/**
 * ============================================================================
 * YAHOO SESSION
 * ============================================================================
 */
function getYahooSession_(forceRefresh) {


  var cache =
    CacheService.getScriptCache();


  if (!forceRefresh) {


    var cached =
      cache.get('yahoo_session');


    if (cached) {
      return JSON.parse(cached);
    }
  }




  var ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/124.0 Safari/537.36';




  var cookieResp =
    UrlFetchApp.fetch(
      'https://fc.yahoo.com',
      {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: {
          'User-Agent': ua
        }
      }
    );




  var cookieHeader =
    extractCookieHeader_(
      cookieResp
    );




  if (!cookieHeader) {


    var altResp =
      UrlFetchApp.fetch(
        'https://finance.yahoo.com',
        {
          muteHttpExceptions: true,
          followRedirects: true,
          headers: {
            'User-Agent': ua
          }
        }
      );




    cookieHeader =
      extractCookieHeader_(
        altResp
      );
  }




  if (!cookieHeader) {


    throw new Error(
      'Yahoo did not return a session cookie.'
    );


  }




  var crumbResp =
    UrlFetchApp.fetch(
      'https://query2.finance.yahoo.com/v1/test/getcrumb',
      {
        muteHttpExceptions: true,
        headers: {
          'User-Agent': ua,
          'Cookie': cookieHeader
        }
      }
    );




  var crumb =
    crumbResp
      .getContentText()
      .trim();




  if (
    !crumb ||
    crumb.indexOf('<') !== -1 ||
    crumbResp.getResponseCode() !== 200
  ) {


    throw new Error(
      'Yahoo did not return a usable crumb (HTTP ' +
      crumbResp.getResponseCode() +
      ').'
    );


  }




  var session = {


    cookie: cookieHeader,


    crumb: crumb,


    ua: ua


  };




  cache.put(
    'yahoo_session',
    JSON.stringify(session),
    1500
  );




  return session;
}




/**
 * ============================================================================
 * COOKIE HELPER
 * ============================================================================
 */
function extractCookieHeader_(resp) {


  var headers =
    resp.getAllHeaders();


  var raw =
    headers['Set-Cookie'] ||
    headers['set-cookie'];




  if (!raw) {
    return null;
  }




  var list =
    Array.isArray(raw)
      ? raw
      : [raw];




  var pairs =
    list.map(function(c) {


      return c.split(';')[0];


    });




  return pairs.join('; ');
}




/**
 * ============================================================================
 * FETCH YAHOO OPTIONS
 * ============================================================================
 */
function fetchYahooOptionsRoot_(
  ticker,
  expirationEpoch,
  session,
  isRetry
) {


  var url =
    'https://query1.finance.yahoo.com/v7/finance/options/' +
    encodeURIComponent(ticker) +
    '?crumb=' +
    encodeURIComponent(session.crumb);




  if (expirationEpoch) {


    url +=
      '&date=' +
      expirationEpoch;


  }




  var resp =
    UrlFetchApp.fetch(
      url,
      {
        muteHttpExceptions: true,
        headers: {
          'User-Agent': session.ua,
          'Cookie': session.cookie
        }
      }
    );




  if (
    resp.getResponseCode() === 401 &&
    !isRetry
  ) {


    var freshSession =
      getYahooSession_(true);




    return fetchYahooOptionsRoot_(
      ticker,
      expirationEpoch,
      freshSession,
      true
    );


  }




  if (resp.getResponseCode() !== 200) {


    throw new Error(
      'Yahoo returned HTTP ' +
      resp.getResponseCode() +
      ' for ' +
      ticker +
      ' — it may be throttling Apps Script right now. Try again shortly.'
    );


  }




  var json =
    JSON.parse(
      resp.getContentText()
    );




  var result =
    json.optionChain &&
    json.optionChain.result &&
    json.optionChain.result[0];




  if (!result) {


    throw new Error(
      'No option chain data returned for ' +
      ticker +
      ' (bad ticker, or no listed options).'
    );


  }




  var out = {


    quote:
      result.quote,


    expirationDates:
      result.expirationDates


  };




  if (
    result.options &&
    result.options[0]
  ) {


    out.calls =
      result.options[0].calls || [];


    out.puts =
      result.options[0].puts || [];


  }




  return out;
}




/**
 * ============================================================================
 * BLACK-SCHOLES DELTA (DeepDive-specific — renamed to avoid colliding with
 * Momentum.gs's blackScholesDelta_, which takes different arguments)
 * ============================================================================
 */
function blackScholesDeltaDeepDive_(
  S,
  K,
  T,
  r,
  q,
  sigma,
  optionType
) {


  var d1 =
    (
      Math.log(S / K) +
      (
        r -
        q +
        (sigma * sigma) / 2
      ) *
      T
    ) /
    (
      sigma *
      Math.sqrt(T)
    );




  var Nd1 =
    normalCdf_(d1);




  if (optionType === 'C') {


    return (
      Math.exp(-q * T) *
      Nd1
    );


  } else {


    return (
      Math.exp(-q * T) *
      (Nd1 - 1)
    );


  }
}




/**
 * ============================================================================
 * NORMAL CDF
 * ============================================================================
 */
function normalCdf_(x) {


  var sign =
    x < 0 ? -1 : 1;




  x =
    Math.abs(x) /
    Math.sqrt(2);




  var a1 = 0.254829592,
      a2 = -0.284496736,
      a3 = 1.421413741,
      a4 = -1.453152027,
      a5 = 1.061405429,
      p = 0.3275911;




  var t =
    1 /
    (
      1 +
      p * x
    );




  var y =
    1 -
    (
      (
        (
          (
            (
              a5 * t +
              a4
            ) *
            t +
            a3
          ) *
          t +
          a2
        ) *
        t +
        a1
      ) *
      t *
      Math.exp(-x * x)
    );




  return (
    0.5 *
    (
      1 +
      sign * y
    )
  );
}




/**
 * ============================================================================
 * OPTION TYPE PARSER
 * ============================================================================
 *
 * Type just holds the letter — "C" or "P". Case-insensitive, trims
 * whitespace.
 * ============================================================================
 */
function parseOptionTypeLabel_(text) {


  var t =
    String(text).trim().toUpperCase();


  if (t === 'C' || t === 'P') {
    return t;
  }


  return null;
}




/**
 * ============================================================================
 * STRIKE FORMATTER
 * ============================================================================
 */
function formatStrikeLabel_(
  strike,
  type
) {


  var num =
    strike % 1 === 0
      ? strike.toFixed(0)
      : strike.toFixed(2);




  return '$' +
    num +
    type;
}




/**
 * ============================================================================
 * ROUND (DeepDive-specific — renamed to avoid colliding with Momentum.gs's
 * identical round2_; harmless today since both did the same thing, but
 * kept separate so a future edit to one can't silently affect the other)
 * ============================================================================
 */
function round2DeepDive_(n) {


  return Math.round(
    n * 100
  ) / 100;
}