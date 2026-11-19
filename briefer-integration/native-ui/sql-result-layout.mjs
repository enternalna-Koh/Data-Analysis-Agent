// Keep Briefer's result controls and behavior; only adapt its table sizing contract.
// Checked replacements intentionally fail when the pinned upstream layout changes.
export function adaptSQLResultLayout(source) {
  const end = source.indexOf('\nfunction SQLAborted(');
  if (end < 0) throw new Error('SQL result boundary no longer matches the pinned Briefer source');
  let success = source.slice(0, end);
  const replace = (from, to) => {
    if (!success.includes(from)) throw new Error('SQL result layout anchor missing: ' + from);
    success = success.replace(from, to);
  };
  replace("'relative w-full h-full flex flex-col justify-between'", "'notebook-sql-result relative w-full flex flex-col',\n        props.dashboardMode && !dashboardModeHasControls(props.dashboardMode) ? 'notebook-sql-result--fill h-full' : 'h-auto'");
  replace('<Transition\n        show=', '<Transition\n        className="notebook-sql-result__table"\n        show=');
  success = success.replaceAll('max-h-[300px]', 'max-h-[460px]');
  replace("'max-w-full ph-no-capture bg-white font-sans'", "'notebook-sql-result__surface max-w-full ph-no-capture bg-white font-sans'");
  replace("'flex w-full items-center justify-between border-gray-200 px-3 h-10 bg-gray-50 text-xs rounded-b-md text-gray-400'", "'notebook-sql-result__footer flex w-full items-center justify-between border-gray-200 px-3 h-10 bg-gray-50 text-xs rounded-b-md text-gray-400'");
  replace("'notebook-sql-result__footer flex", "props.dashboardMode && !dashboardModeHasControls(props.dashboardMode) && pageCount <= 1 && 'notebook-sql-result__footer--hidden',\n          'notebook-sql-result__footer flex");
  // A complete result needs only a scrollable viewport, not a new server page on every resize.
  // Sidebar thumbnails must never change the live card's shared page size.
  replace('? props.dashboardPage\n      : props.page', '? (result.rows.length >= result.count ? 0 : props.dashboardPage)\n      : props.page');
  replace('? result.dashboardPageCount\n      : result.pageCount', '? (result.rows.length >= result.count ? 1 : result.dashboardPageCount)\n      : result.pageCount');
  replace('!props.dashboardMode ||\n      dashboardModeHasControls(props.dashboardMode)', "!props.dashboardMode ||\n      props.loadingPage ||\n      result.rows.length >= result.count ||\n      (props.dashboardMode._tag === 'editing' && props.dashboardMode.position === 'sidebar') ||\n      dashboardModeHasControls(props.dashboardMode)");
  replace('? result.dashboardRows.slice(', '? result.rows.length >= result.count ? result.rows : result.dashboardRows.slice(');
  replace('    result.dashboardPageSize,', '    props.loadingPage,\n    result.rows.length,\n    result.dashboardPageSize,');
  replace('const footerSize = 40', '// Pagination only needs space when all result rows cannot fit.');
  replace('const height = container.clientHeight', 'const height = container.clientHeight\n      const footerSize = result.count > Math.max(1, Math.floor((height - tableHeaderSize) / tableRowSize)) ? 40 : 0');
  replace('const tableRowSize = 29', 'const tableRowSize = 36');
  replace('const maxPageSize = Math.floor(', 'const maxPageSize = Math.max(1, Math.floor(');
  replace('(height - tableHeaderSize - footerSize) / tableRowSize\n      )', '(height - tableHeaderSize - footerSize) / tableRowSize\n      ))');
  replace('    result.dashboardPageSize,', '    result.count,\n    result.dashboardPageSize,');
  replace('      observer.disconnect()', '      observer.disconnect()\n      cb.cancel()');
  return success + source.slice(end);
}
