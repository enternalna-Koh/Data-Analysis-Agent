export const BRAND_NAME = 'Analysis';

// Minimal geometric container-stack mark (light & dark themes) — no whale/fish imagery.
export const FAVICON_LIGHT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none">
  <rect x="4" y="5" width="10" height="8" rx="2" fill="#111827"/>
  <rect x="18" y="5" width="10" height="8" rx="2" fill="#111827" fill-opacity="0.55"/>
  <rect x="4" y="17" width="10" height="10" rx="2" fill="#111827" fill-opacity="0.55"/>
  <rect x="18" y="17" width="10" height="10" rx="2" fill="#111827"/>
</svg>`;

export const FAVICON_DARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none">
  <rect x="4" y="5" width="10" height="8" rx="2" fill="#F8FAFC"/>
  <rect x="18" y="5" width="10" height="8" rx="2" fill="#F8FAFC" fill-opacity="0.6"/>
  <rect x="4" y="17" width="10" height="10" rx="2" fill="#F8FAFC" fill-opacity="0.6"/>
  <rect x="18" y="17" width="10" height="10" rx="2" fill="#F8FAFC"/>
</svg>`;

function svgDataUri(svg) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\s+/g, ' ').trim())}`;
}

export const FAVICON_LIGHT_DATA_URI = svgDataUri(FAVICON_LIGHT_SVG);
export const FAVICON_DARK_DATA_URI = svgDataUri(FAVICON_DARK_SVG);

export const MANIFEST_JSON = JSON.stringify({
  name: BRAND_NAME,
  short_name: BRAND_NAME,
  start_url: './',
  scope: './',
  display: 'fullscreen',
  icons: [
    {
      src: 'favicon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    },
  ],
}, null, 2);

export const BRAND_HEAD_STYLE = [
  '[class*="_brandMark"]:empty,[class*="_railMark"]:empty,[class*="_fishHitbox"]:empty,',
  '[class*="_brandMark"]:has(>[data-slot="sidebar.brand.mark"]:empty),',
  '[class*="_railMark"]:has(>[data-slot="sidebar.brand.mark"]:empty),',
  '[class*="_fishHitbox"]:has(>[data-slot="conversation.hero.brand.mark"]:empty){display:none!important}',
  '[class*="_railMark"]:empty+[class*="_panelIcon"],',
  '[class*="_railMark"]:has(>[data-slot="sidebar.brand.mark"]:empty)+[class*="_panelIcon"]{display:inline!important}',
  '[class*="_runningWhaleAnimated"],[class*="_runningWhaleStill"]{display:none!important}',
  '[class*="_runningIcon"]::after{content:"";width:10px;height:10px;margin:auto;border:1.75px solid currentColor;border-top-color:transparent;border-radius:50%;animation:daa-brand-spin .8s linear infinite}',
  '@keyframes daa-brand-spin{to{transform:rotate(360deg)}}',
  '@media (prefers-reduced-motion:reduce){[class*="_runningIcon"]::after{animation:none;border-top-color:currentColor}}',
].join('');

const BRAND_TEXT_PATTERN = /(?<![@/.a-zA-Z0-9_-])DeepSeek\s+Harness(?![a-zA-Z0-9_]|\.[a-zA-Z])/gi;
const CHROME_COPY_REPLACEMENTS = [
  [/帮助改进\s*DeepSeek\s*模型与产品/gi, `帮助改进 ${BRAND_NAME} 产品`],
  [/Help improve DeepSeek models and products\./gi, `Help improve ${BRAND_NAME} products.`],
  [/(?:(?<=[\u4e00-\u9fff]) +)?(?<![A-Za-z0-9_-])Bot\s*模式/g, '机器人模式'],
];

/** Replace upstream product brand ("DeepSeek Harness") without altering model names, third-party account copy, or user prose. */
export function replaceBrandText(text) {
  if (typeof text !== 'string' || !/deepseek\s+harness/i.test(text)) return text;
  return text.replace(BRAND_TEXT_PATTERN, BRAND_NAME);
}

/** Rewrite upstream DSH chrome labels and session-log opt-in copy without altering model names or user prose. */
export function replaceChromeCopy(text) {
  if (typeof text !== 'string') return text;
  let out = replaceBrandText(text);
  for (const [pattern, replacement] of CHROME_COPY_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const FAVICON_LINKS = [
  `<link rel="icon" type="image/svg+xml" href="${FAVICON_DARK_DATA_URI}" media="(prefers-color-scheme: dark)" />`,
  `<link rel="icon" type="image/svg+xml" href="${FAVICON_LIGHT_DATA_URI}" media="(prefers-color-scheme: light)" />`,
  `<link rel="shortcut icon" type="image/svg+xml" href="${FAVICON_LIGHT_DATA_URI}" />`,
].join('\n    ');

/** Rewrite upstream index.html title, favicons, and head style before first paint (idempotent). */
export function rewriteBrandIndexHtml(html) {
  let out = String(html);
  // Strip any existing icon links so cached whale SVGs are never requested.
  out = out.replace(/<link\b[^>]*\brel=["'](?:shortcut\s+icon|icon|apple-touch-icon)["'][^>]*>\s*/gi, '');
  if (/<title>[\s\S]*?<\/title>/i.test(out)) {
    out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${BRAND_NAME}</title>`);
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `  <title>${BRAND_NAME}</title>\n  </head>`);
  }
  const styleTag = `<style id="daa-brand-override">${BRAND_HEAD_STYLE}</style>`;
  if (!out.includes('id="daa-brand-override"')) {
    const injected = `  ${FAVICON_LINKS}\n    ${styleTag}\n  `;
    out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${injected}</head>`) : `${injected}${out}`;
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `  ${FAVICON_LINKS}\n  </head>`);
  }
  return out;
}

function staticAssetHandler(body, contentType) {
  const payload = Buffer.from(body, 'utf8');
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-cache',
      'content-length': payload.length,
    });
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
}

/** Register white-label HTML transform and non-whale icon/manifest routes on DSH webServer. */
export function installWebBranding(ctx) {
  if (!ctx?.webServer) return;
  if (typeof ctx.webServer.tapIndex === 'function') {
    ctx.effect(() => ctx.webServer.tapIndex(rewriteBrandIndexHtml), 'graphic-analysis: web branding html');
  }
  if (typeof ctx.webServer.register === 'function') {
    const routes = [
      ['/favicon.svg', FAVICON_LIGHT_SVG, 'image/svg+xml; charset=utf-8'],
      ['/favicon-dark.svg', FAVICON_DARK_SVG, 'image/svg+xml; charset=utf-8'],
      ['/favicon.ico', FAVICON_LIGHT_SVG, 'image/svg+xml; charset=utf-8'],
      ['/manifest.webmanifest', MANIFEST_JSON, 'application/manifest+json; charset=utf-8'],
    ];
    for (const [path, body, contentType] of routes) {
      ctx.effect(
        () => ctx.webServer.register({ kind: 'exact', path, handler: staticAssetHandler(body, contentType) }),
        `graphic-analysis: brand asset ${path}`,
      );
    }
  }
}
