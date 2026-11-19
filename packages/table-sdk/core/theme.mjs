export function tableTheme(dark) {
  const bg = dark ? '#18181b' : '#ffffff', fg = dark ? '#e4e4e7' : '#18181b';
  const border = dark ? '#3f3f46' : '#e4e4e7', header = dark ? '#27272a' : '#f8fafc';
  return {
    underlayBackgroundColor: bg,
    defaultStyle: { color: fg, bgColor: bg, borderColor: border, fontSize: 14, fontFamily: '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif', padding: [8, 12], textOverflow: 'ellipsis' },
    headerStyle: { color: fg, bgColor: header, borderColor: border, fontSize: 14, fontWeight: 600, padding: [8, 12] },
    rowHeaderStyle: { color: fg, bgColor: header, borderColor: border },
    bodyStyle: { color: fg, bgColor: bg, borderColor: border, hover: { cellBgColor: dark ? '#303544' : '#eff6ff' } },
    frameStyle: { borderColor: border, borderLineWidth: 1, cornerRadius: 6 },
    // Overlay is painted above text and grid lines, so its fill must be translucent.
    selectionStyle: {
      selectionFillMode: 'overlay',
      cellBgColor: dark ? 'rgba(96, 165, 250, 0.22)' : 'rgba(59, 130, 246, 0.14)',
      cellBorderColor: '#3b82f6',
    },
    scrollStyle: { scrollSliderColor: dark ? '#71717a' : '#a1a1aa', scrollRailColor: header, width: 8, visible: 'scrolling' },
  };
}
