'use strict';

/**
 * Fingerprint patches injected into every document before page scripts run.
 *
 * Layer 1 for headless: removes the static tells Cloudflare Turnstile / Clerk's
 * captcha probe first. Layer 2 is a residential exit IP (see lib/proxy.js),
 * because a clean fingerprint on a datacenter ASN still scores badly.
 */

const STEALTH_SOURCE = `(() => {
  const define = (obj, prop, value) => {
    try {
      Object.defineProperty(obj, prop, { get: () => value, configurable: true, enumerable: true });
    } catch { /* frozen host object */ }
  };

  // Native-looking toString for everything we replace.
  const patched = new WeakSet();
  const origToString = Function.prototype.toString;
  const fakeNative = (fn) => { if (typeof fn === 'function') patched.add(fn); return fn; };
  Function.prototype.toString = fakeNative(function () {
    return patched.has(this) ? 'function () { [native code] }' : origToString.call(this);
  });

  // --- Automation flags -----------------------------------------------------
  define(navigator, 'webdriver', undefined);
  try { delete Object.getPrototypeOf(navigator).webdriver; } catch {}

  // --- Language -------------------------------------------------------------
  define(navigator, 'languages', ['en-US', 'en']);
  define(navigator, 'language', 'en-US');

  // --- Plugins (headless reports an empty list) -----------------------------
  const pluginNames = [
    ['PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format'],
  ];
  const fakePlugins = pluginNames.map(([name, filename, desc]) => {
    const p = Object.create(Plugin.prototype);
    define(p, 'name', name);
    define(p, 'filename', filename);
    define(p, 'description', desc);
    define(p, 'length', 1);
    return p;
  });
  const pluginArray = Object.create(PluginArray.prototype);
  pluginArray.item = fakeNative((i) => fakePlugins[i] || null);
  pluginArray.namedItem = fakeNative((n) => fakePlugins.find((p) => p.name === n) || null);
  fakePlugins.forEach((p, i) => { pluginArray[i] = p; });
  define(pluginArray, 'length', fakePlugins.length);
  define(navigator, 'plugins', pluginArray);
  define(navigator, 'mimeTypes', Object.create(MimeTypeArray.prototype));

  // --- Hardware -------------------------------------------------------------
  define(navigator, 'hardwareConcurrency', 8);
  define(navigator, 'deviceMemory', 8);
  define(navigator, 'maxTouchPoints', 0);
  define(navigator, 'platform', 'Win32');
  define(navigator, 'vendor', 'Google Inc.');

  // --- WebGL (headless leaks SwiftShader) -----------------------------------
  const GPU_VENDOR = 'Google Inc. (NVIDIA)';
  const GPU_RENDERER = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';
  [window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach((Ctx) => {
    if (!Ctx || !Ctx.prototype.getParameter) return;
    const orig = Ctx.prototype.getParameter;
    Ctx.prototype.getParameter = fakeNative(function (param) {
      if (param === 37445) return GPU_VENDOR;
      if (param === 37446) return GPU_RENDERER;
      return orig.call(this, param);
    });
  });

  // --- Permissions mismatch -------------------------------------------------
  if (navigator.permissions && navigator.permissions.query) {
    const origQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = fakeNative((desc) => (
      desc && desc.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission, onchange: null })
        : origQuery(desc)
    ));
  }

  // --- chrome.* surface -----------------------------------------------------
  if (!window.chrome) window.chrome = {};
  window.chrome.runtime = window.chrome.runtime || {};
  if (window.chrome.runtime.id === undefined) {
    window.chrome.runtime.connect = fakeNative(() => ({ onMessage: { addListener() {} }, postMessage() {} }));
    window.chrome.runtime.sendMessage = fakeNative(() => { throw new Error('not available'); });
  }
  if (!window.chrome.loadTimes) {
    const now = () => Date.now() / 1000;
    window.chrome.loadTimes = fakeNative(() => ({
      requestTime: now(), startLoadTime: now(), commitLoadTime: now(),
      finishDocumentLoadTime: now(), finishLoadTime: now(), firstPaintTime: now(),
      firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: true,
      wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
      wasAlternateProtocolAvailable: false, connectionInfo: 'h2',
    }));
  }
  if (!window.chrome.csi) {
    window.chrome.csi = fakeNative(() => ({ onloadT: Date.now(), startE: Date.now(), pageT: 1, tran: 15 }));
  }

  // --- Media devices --------------------------------------------------------
  if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
    const orig = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices = fakeNative(async () => {
      const list = await orig().catch(() => []);
      if (list && list.length) return list;
      return [
        { deviceId: 'default', kind: 'audioinput', label: 'Default - Microphone (Realtek High Definition Audio)', groupId: 'g1' },
        { deviceId: 'default', kind: 'audiooutput', label: 'Default - Speakers (Realtek High Definition Audio)', groupId: 'g1' },
        { deviceId: 'default', kind: 'videoinput', label: 'Integrated Camera', groupId: 'g2' },
      ];
    });
  }

  // --- Screen sanity --------------------------------------------------------
  if (screen.width < 1024) {
    define(screen, 'width', 1920);
    define(screen, 'height', 1080);
    define(screen, 'availWidth', 1920);
    define(screen, 'availHeight', 1040);
  }
  if (window.outerWidth === 0) {
    define(window, 'outerWidth', 1920);
    define(window, 'outerHeight', 1080);
  }

  // --- Page visibility ------------------------------------------------------
  // An off-screen window reports "hidden", which throttles rAF and can starve
  // challenge widgets. Keep the document looking focused.
  ['hidden', 'webkitHidden', 'mozHidden', 'msHidden'].forEach((prop) => {
    try { Object.defineProperty(document, prop, { get: () => false, configurable: true }); } catch {}
  });
  ['visibilityState', 'webkitVisibilityState'].forEach((prop) => {
    try { Object.defineProperty(document, prop, { get: () => 'visible', configurable: true }); } catch {}
  });
  document.hasFocus = fakeNative(() => true);
})();`;

const LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--disable-infobars',
  '--disable-features=IsolateOrigins,site-per-process,AutomationControlled',
  '--lang=en-US,en',
  '--window-size=1920,1080',
  '--window-position=0,0',
  '--force-device-scale-factor=1',
  '--no-default-browser-check',
  '--no-first-run',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--mute-audio',
];

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

/**
 * The real UA is the only safe one to present: Cloudflare compares the header
 * against the JS-visible brand/version. Headless Chromium only needs the
 * "Headless" token stripped, never a fabricated version.
 */
function normalizeUserAgent(actual) {
  if (!actual) return DESKTOP_UA;
  return actual
    .replace(/HeadlessChrome\//g, 'Chrome/')
    .replace(/HeadlessEdg\//g, 'Edg/')
    .replace(/\sHeadless\b/g, '');
}

/**
 * Client-hint alignment, only applied when the UA string was rewritten.
 * A headed browser already reports consistent brand/version values, and
 * overriding them there is an instant mismatch tell.
 */
function clientHintSource({ major, fullVersion, isEdge }) {
  const brands = [
    { brand: 'Not_A Brand', version: '8' },
    { brand: 'Chromium', version: major },
    isEdge ? { brand: 'Microsoft Edge', version: major } : { brand: 'Google Chrome', version: major },
  ].sort((a, b) => (a.brand === 'Not_A Brand' ? 1 : b.brand === 'Not_A Brand' ? -1 : 0));

  return `(() => {
    const brands = ${JSON.stringify(brands)};
    const full = ${JSON.stringify(fullVersion)};
    try {
      Object.defineProperty(navigator, 'userAgentData', {
        configurable: true,
        get: () => ({
          brands, mobile: false, platform: 'Windows',
          getHighEntropyValues: async () => ({
            architecture: 'x86', bitness: '64', brands,
            fullVersionList: brands.map((b) => ({ brand: b.brand, version: full })),
            mobile: false, model: '', platform: 'Windows',
            platformVersion: '15.0.0', uaFullVersion: full, wow64: false,
          }),
          toJSON: () => ({ brands, mobile: false, platform: 'Windows' }),
        }),
      });
    } catch {}
  })();`;
}

/** Installs the fingerprint patch on a page session. Call before navigating. */
async function applyStealth(page) {
  const actual = await page.evaluate('navigator.userAgent', { awaitPromise: false }).catch(() => null);
  const rewritten = Boolean(actual && /Headless/i.test(actual));
  const ua = normalizeUserAgent(actual);

  await page.session.send('Page.addScriptToEvaluateOnNewDocument', { source: STEALTH_SOURCE });

  if (!rewritten) {
    // Headed: leave UA and client hints untouched, they are already consistent.
    return ua;
  }

  const fullVersion = (ua.match(/Chrome\/([\d.]+)/) || [, '141.0.0.0'])[1];
  const major = fullVersion.split('.')[0];
  const isEdge = /\bEdg\//.test(ua);

  await page.session.send('Page.addScriptToEvaluateOnNewDocument', {
    source: clientHintSource({ major, fullVersion, isEdge }),
  });

  await page.session.send('Network.setUserAgentOverride', {
    userAgent: ua,
    acceptLanguage: 'en-US,en;q=0.9',
    platform: 'Win32',
    userAgentMetadata: {
      brands: [
        { brand: 'Not_A Brand', version: '8' },
        { brand: 'Chromium', version: major },
        isEdge ? { brand: 'Microsoft Edge', version: major } : { brand: 'Google Chrome', version: major },
      ],
      fullVersionList: [
        { brand: 'Not_A Brand', version: '8.0.0.0' },
        { brand: 'Chromium', version: fullVersion },
        isEdge ? { brand: 'Microsoft Edge', version: fullVersion } : { brand: 'Google Chrome', version: fullVersion },
      ],
      fullVersion,
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  }).catch(() => {});
  return ua;
}

module.exports = {
  applyStealth, STEALTH_SOURCE, LAUNCH_ARGS, DESKTOP_UA, normalizeUserAgent,
};
