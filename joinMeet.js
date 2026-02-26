// Automate joining a Google Meet using Puppeteer (non-headless)
const puppeteer = require('puppeteer');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function safeEvaluate(page, fn, retries = 3, delayMs = 500) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await page.evaluate(fn);
    } catch (err) {
      lastErr = err;
      const msg = String(err && err.message || err);
      if (msg.includes('detached Frame')) {
        try {
          await page.waitForFunction(() => document.readyState === 'complete', { timeout: 3000 });
        } catch (_) {}
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// Helper to click "Join now" or "Ask to join" button (no XPath)
async function clickJoin(page) {
  const matchTexts = (process.env.JOIN_TEXTS || 'Join now,Join,Ask to join,Join and present')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await page.bringToFront();
    } catch (_) {}
    try {
      await page.waitForSelector('body', { timeout: 5000 });
    } catch (_) {}
    let handles = [];
    try {
      handles = await page.$$('button, div[role="button"]');
    } catch (err) {
      const msg = String(err && err.message || err);
      if (msg.includes('detached Frame') || msg.includes('Execution context was destroyed')) {
        await sleep(500);
        continue;
      }
      throw err;
    }
    for (const h of handles) {
      try {
        const info = await h.evaluate(el => {
          const t = (el.innerText || el.textContent || '').trim().toLowerCase();
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          const r = el.getBoundingClientRect();
          const visible = r.width > 0 && r.height > 0;
          return { t, aria, visible };
        });
        if (!info.visible) continue;
        if (matchTexts.some(x => info.t.includes(x.toLowerCase())) || info.aria.includes('join')) {
          await h.click();
          return true;
        }
      } catch (err) {
        const msg = String(err && err.message || err);
        if (msg.includes('detached Frame') || msg.includes('Execution context was destroyed')) {
          continue;
        }
      }
    }
    try {
      await page.keyboard.press('Enter');
    } catch (_) {}
    await sleep(800);
  }
  // Try within frames (Meet often nests UI)
  try {
    const frames = page.frames();
    for (const frame of frames) {
      let fh = [];
      try {
        fh = await frame.$$('button, div[role="button"]');
      } catch (err) {
        const msg = String(err && err.message || err);
        if (msg.includes('detached Frame') || msg.includes('Execution context was destroyed')) {
          continue;
        }
        throw err;
      }
      for (const h of fh) {
        try {
          const info = await h.evaluate(el => {
            const t = (el.innerText || el.textContent || '').trim().toLowerCase();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const r = el.getBoundingClientRect();
            const visible = r.width > 0 && r.height > 0;
            return { t, aria, visible };
          });
          if (!info.visible) continue;
          if (matchTexts.some(x => info.t.includes(x)) || info.aria.includes('join')) {
            await h.click();
            return true;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return false;
}

// Wait until we detect a "joined" state
async function waitForJoined(page, timeoutMs) {
  const timeout = Number(timeoutMs) || 60000;

  const selectors = [
    "button[aria-label*='Leave']",
    "button[aria-label*='call']",
    "button[data-tooltip*='Leave']",
    "div[role='button'][aria-label*='Leave']",
    "div[role='button'][aria-label*='call']"
  ];

  for (const sel of selectors) {
    try {
      await page.waitForSelector(sel, { timeout });
      console.log("Joined detected via:", sel);
      return true;
    } catch (_) {}
  }

  return false;
}

async function checkBlockedStates(page) {
  return safeEvaluate(page, () => {
    const text = document.body ? (document.body.innerText || '') : '';
    if (text.includes("You can't join this video call")) return true;
    if (text.includes('Invalid video call name')) return true;
    return false;
  });
}

async function joinMeet(meetingUrl) {
  // Launch Puppeteer in non-headless mode with reasonable defaults
  const browser = await puppeteer.launch({
    headless: String(process.env.HEADLESS || 'false').toLowerCase() === 'true',
    executablePath: process.env.CHROME_PATH || undefined,
    userDataDir: process.env.USER_DATA_DIR || undefined,
    args: [
  '--autoplay-policy=no-user-gesture-required',
  '--disable-notifications',
  '--use-fake-ui-for-media-stream',
  '--disable-blink-features=AutomationControlled',
  '--no-sandbox'
]
  });
  const page = await browser.newPage();

  // Navigate to the meeting URL
  await page.goto(meetingUrl, { waitUntil: 'networkidle2' });
  try {
    await page.waitForFunction(() => document.readyState === 'complete', { timeout: 10000 });
  } catch (_) {}
  await sleep(1500);
  await disablePrejoinMedia(page);

  // Attempt to click "Join now" or "Ask to join"
  let clicked = await clickJoin(page);
  const maxRetries = 5;
  let attempts = 0;
  while (!clicked && attempts < maxRetries) {
    await sleep(2000);
    clicked = await clickJoin(page);
    attempts++;
  }
  if (!clicked) {
    throw new Error('Failed to locate and click join controls');
  }

  // Wait until meeting is joined
  const inMeeting = await waitForJoined(page, process.env.WAIT_ADMISSION_MS);
  if (!inMeeting) {
    // Check known blocked states (host gate or invalid name)
    if (await checkBlockedStates(page)) {
      throw new Error('Blocked from joining: host admission required or invalid meeting code');
    }
    throw new Error('Did not detect joined meeting state');
  }

  return { browser, page };
}

module.exports = { joinMeet };

async function disablePrejoinMedia(page) {
  try { await page.bringToFront(); } catch (_) {}
  try { await page.waitForSelector('body', { timeout: 5000 }); } catch (_) {}
  let cameraOff = false;
  let micMuted = false;
  try {
    const camBtn = await page.$("button[aria-label*='Turn off camera'], div[role='button'][aria-label*='Turn off camera']");
    if (camBtn) {
      await camBtn.click();
      cameraOff = true;
    } else {
      const camOnLbl = await page.$("button[aria-label*='Turn on camera'], div[role='button'][aria-label*='Turn on camera']");
      if (camOnLbl) cameraOff = true;
    }
  } catch (_) {}
  try {
    const micBtn = await page.$("button[aria-label*='Turn off microphone'], div[role='button'][aria-label*='Turn off microphone']");
    if (micBtn) {
      await micBtn.click();
      micMuted = true;
    } else {
      const micOnLbl = await page.$("button[aria-label*='Turn on microphone'], div[role='button'][aria-label*='Turn on microphone']");
      if (micOnLbl) micMuted = true;
    }
  } catch (_) {}
  if (!cameraOff) {
    try {
      await page.keyboard.down('Control');
      await page.keyboard.press('E');
      await page.keyboard.up('Control');
      await sleep(800);
    } catch (_) {}
  }
  if (!micMuted) {
    try {
      await page.keyboard.down('Control');
      await page.keyboard.press('D');
      await page.keyboard.up('Control');
      await sleep(800);
    } catch (_) {}
  }
  await sleep(1200);
  try {
    const camStateOff = await page.$("button[aria-label*='Turn on camera'], div[role='button'][aria-label*='Turn on camera']");
    if (camStateOff) {
      console.log('[Bot] Camera turned OFF');
    }
  } catch (_) {}
  try {
    const micStateMuted = await page.$("button[aria-label*='Turn on microphone'], div[role='button'][aria-label*='Turn on microphone']");
    if (micStateMuted) {
      console.log('[Bot] Microphone muted');
    }
  } catch (_) {}
  console.log('[Bot] Pre-join media disabled');
}
