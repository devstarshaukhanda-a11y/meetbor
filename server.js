// Load environment variables
require('dotenv').config();

const fetch = require('node-fetch');
const express = require('express');
const path = require('path');
const fs = require('fs');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { joinMeet } = require('./joinMeet');
const { startContinuousRecording } = require('./recordAudio');
const { calendarAuthRouter, ensureCalendarDir } = require('./calendar/googleAuth');
const { startMeetingScheduler } = require('./scheduler/meetingScheduler');

const app = express();
const PORT = process.env.PORT || 3000;

// Ensure required runtime directories exist
const recordingsDir = path.join(__dirname, 'recordings');
const transcriptsDir = path.join(__dirname, 'transcripts');
const tasksDir = path.join(__dirname, 'tasks');
fs.mkdirSync(recordingsDir, { recursive: true });
fs.mkdirSync(transcriptsDir, { recursive: true });
fs.mkdirSync(tasksDir, { recursive: true });

// Parse JSON bodies
app.use(express.json());
app.use(calendarAuthRouter);
ensureCalendarDir();

// Shared orchestration function to join, record, and optionally transcribe
async function startMeetingFlow({ meetingUrl, timestamp }) {
  const outputPath = path.join(recordingsDir, `meeting-${timestamp}.wav`);
  let browser;
  let page;
  try {
    console.log('[Server] Launching Puppeteer and joining meeting...');
    ({ browser, page } = await joinMeet(meetingUrl));
    console.log('[Server] Meeting joined');
    console.log('[Server] Recording started');

    const recorder = await startContinuousRecording({
      outputPath,
      windowsDeviceName: process.env.WINDOWS_AUDIO_DEVICE || 'virtual-audio-capturer',
      linuxSource: process.env.LINUX_AUDIO_SOURCE || 'default'
    });

    await watchMeetingEnd(page);
    console.log('[Server] Meeting ended detected');
    const stopInfo = await recorder.stop();
    console.log('[Server] Recording stopped');
    console.log('[Bot] Recording stopped');
    console.log(`[Server] Recording finished. File saved: ${stopInfo.outputPath}`);

    let transcriptPath = null;
    let transcriptText = null;
    try {
      transcriptText = await transcribeAudioWithGeminiRotating(stopInfo.outputPath);
      transcriptPath = path.join(transcriptsDir, `meeting-${timestamp}.txt`);
      await fs.promises.writeFile(transcriptPath, transcriptText, 'utf8');
      const readBack = await fs.promises.readFile(transcriptPath, 'utf8');
      let tasks = [];
      try {
        tasks = await extractTasksWithGeminiRotating(readBack);
        console.log('[Bot] Tasks generated');
      } catch (err) {
        const msg = err?.message || String(err);
        if (msg.includes('429') || msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('rate limit')) {
          console.log('[Bot] Gemini quota exceeded — tasks skipped');
          tasks = [];
        } else {
          tasks = [];
        }
      }
      try {
        const tasksFilePath = path.join(tasksDir, `meeting-${timestamp}-tasks.txt`);
        const tasksText = generateTasksText(tasks);
        fs.writeFileSync(tasksFilePath, tasksText, 'utf8');
      } catch (_) {}
      return {
        success: true,
        recordingPath: stopInfo.outputPath,
        transcriptPath,
        transcript: readBack,
        tasks
      };
    } catch (err) {
      console.error('[Server] Transcription failed:', err.message || err);
      return {
        success: true,
        recordingPath: stopInfo.outputPath,
        transcriptPath,
        transcript: transcriptText || null,
        tasks: []
      };
    }
  } finally {
    // Clean up browser
    if (page) {
      try { await page.close(); } catch (_) {}
    }
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
    console.log('[Bot] Browser closed');
  }
}

// Endpoint to start meeting join and recording
app.post('/start-meeting', async (req, res) => {
  // Validate input
  const { meetingUrl } = req.body || {};
  if (!meetingUrl || typeof meetingUrl !== 'string') {
    return res.status(400).json({ error: 'meetingUrl is required' });
  }

  // Prepare output file path with timestamp
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    const result = await startMeetingFlow({ meetingUrl, timestamp });
    res.json(result);
  } catch (error) {
    console.error('[Server] Error during meeting flow:', error);
    res.status(500).json({ error: 'Failed to start meeting and record audio', details: error.message || String(error) });
  }
});

// GET variant for convenience when hitting from a browser
app.get('/start-meeting', async (req, res) => {
  let meetingUrl = req.query.meetingUrl || process.env.DEFAULT_MEETING_URL;
  if (!meetingUrl) {
    return res.type('html').send(`
      <!doctype html>
      <html>
        <head><meta charset="utf-8"><title>Start Meeting</title></head>
        <body>
          <p>Provide query params:</p>
          <pre>/start-meeting?meetingUrl=https%3A%2F%2Fmeet.google.com%2Fxxx-xxxx-xxx</pre>
          <p>Or go back <a href="/">home</a> to use the form.</p>
        </body>
      </html>
    `);
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    const result = await startMeetingFlow({ meetingUrl, timestamp });
    res.json(result);
  } catch (error) {
    console.error('[Server] Error during meeting flow (GET):', error);
    res.status(500).json({ error: 'Failed to start meeting and record audio', details: error.message || String(error) });
  }
});

// Health check
app.get('/', (_req, res) => {
  res.type('html').send(`
    <!doctype html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Meeting Bot</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 24px; }
          label { display:block; margin: 8px 0 4px; }
          input { width: 480px; padding: 8px; }
          button { margin-top: 12px; padding: 8px 16px; }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 20px; }
          .card { border: 1px solid #ddd; border-radius: 8px; padding: 12px; background: #fff; }
          .scroll { max-height: 260px; overflow: auto; white-space: pre-wrap; }
          .badge { display: inline-block; padding: 4px 8px; border-radius: 999px; background: #eef; color: #225; font-size: 12px; }
          .title { font-weight: 600; margin-bottom: 6px; }
          .deadline { font-weight: 700; }
          .pri-high { color: #b71c1c; }
          .pri-medium { color: #ef6c00; }
          .pri-low { color: #2e7d32; }
          pre { background:#f5f5f5; padding:12px; overflow:auto; }
        </style>
      </head>
      <body>
        <h1>Meeting Bot</h1>
        <p>Bot will record and transcribe the meeting until it ends automatically.</p>
        <form id="frm">
          <label>Meeting URL</label>
          <input id="meetingUrl" type="text" placeholder="https://meet.google.com/xxx-xxxx-xxx" />
          <button type="submit">Start Meeting</button>
        </form>
        <p>You can also use GET: <code>/start-meeting?meetingUrl=...&duration=60</code></p>
        <h3>Response</h3>
        <div class="grid">
          <div class="card">
            <div class="title">Transcript</div>
            <div id="transcript" class="scroll"></div>
          </div>
          <div class="card">
            <div class="title">Tasks</div>
            <div id="tasks"></div>
          </div>
        </div>
        <h3>Raw</h3>
        <pre id="out"></pre>
        <script>
          const frm = document.getElementById('frm');
          const out = document.getElementById('out');
          frm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const meetingUrl = document.getElementById('meetingUrl').value.trim();
            out.textContent = 'Starting...';
            try {
              const resp = await fetch('/start-meeting', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ meetingUrl })
              });
              const data = await resp.json();
              out.textContent = JSON.stringify(data, null, 2);
              document.getElementById('transcript').textContent = data.transcript || '';
              const tasksWrap = document.getElementById('tasks');
              tasksWrap.innerHTML = '';
              (data.tasks || []).forEach(t => {
                const priCls = (t.priority || '').toLowerCase() === 'high' ? 'pri-high'
                  : (t.priority || '').toLowerCase() === 'medium' ? 'pri-medium' : 'pri-low';
                const el = document.createElement('div');
                el.className = 'card';
                el.innerHTML =
                  '<div class="title">' + (t.title || '') + '</div>' +
                  '<div>' + (t.description || '') + '</div>' +
                  '<div style="margin-top:8px;">' +
                    '<span class="badge">' + (t.owner || 'Unassigned') + '</span>' +
                    '<span class="deadline" style="margin-left:8px;">' + (t.deadline || '') + '</span>' +
                    '<span class="' + priCls + '" style="margin-left:8px;">' + (t.priority || '') + '</span>' +
                  '</div>';
                tasksWrap.appendChild(el);
              });
            } catch (err) {
              out.textContent = String(err);
            }
          });
        </script>
      </body>
    </html>
  `);
});

// Start server
app.listen(PORT, () => {
  console.log(`[Server] Listening on http://localhost:${PORT}`);
  console.log('[Scheduler] Initialized');
  startMeetingScheduler({
    fetchIntervalMs: 60000,
    onTick: () => {
      console.log('[Scheduler] Tick — checking meetings...');
    },
    triggerJoin: async (meetLink) => {
      console.log('[Scheduler] Auto joining:', meetLink);
      try {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        await startMeetingFlow({ meetingUrl: meetLink, timestamp });
      } catch (err) {
        console.log('[Scheduler] Join trigger failed', err?.message || String(err));
      }
    }
  });
});

async function transcribeAudioWithGeminiRotating(audioPath) {
  const keys = getGeminiKeys();
  const models = [
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-pro'
  ];
  const fileData = await fs.promises.readFile(audioPath);
  const base64 = fileData.toString('base64');
  const parts = [
    { text: 'Transcribe this meeting audio with punctuation.' },
    { inlineData: { mimeType: 'audio/wav', data: base64 } }
  ];
  return await geminiGenerate(keys, models, parts);
}

async function extractTasksWithGeminiRotating(transcript) {
  const keys = getGeminiKeys();
  const models = [
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-pro'
  ];
  const prompt =
    'Extract tasks with title, owner, deadline.\nReturn JSON array only. No extra text.\nTranscript:\n' +
    String(transcript || '');
  const parts = [{ text: prompt }];
  const text = await geminiGenerate(keys, models, parts);
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch (_) {}
  const s = text;
  const i = s.indexOf('[');
  const j = s.lastIndexOf(']');
  if (i !== -1 && j !== -1 && j > i) {
    try {
      const slice = s.slice(i, j + 1);
      const parsed2 = JSON.parse(slice);
      if (Array.isArray(parsed2)) return parsed2;
    } catch (_) {}
  }
  return [];
}

function getGeminiKeys() {
  const s = process.env.GEMINI_API_KEYS || '';
  const list = s.split(',').map(x => x.trim()).filter(Boolean);
  if (list.length) return list;
  const single = process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : [];
  return single;
}

async function geminiGenerate(keys, models, parts) {
  if (!keys.length) throw new Error('No Gemini API keys configured');
  let lastErr = null;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const modelIdx = Math.min(attempt, models.length - 1);
    const keyIdx = Math.min(Math.floor(attempt / 2), keys.length - 1);
    const modelName = models[modelIdx];
    const apiKey = keys[keyIdx];
    try {
      console.log(`[Gemini] Using key${keyIdx + 1} + ${modelName}`);
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({ model: modelName });
      const result = await model.generateContent(parts);
      const response = await result.response;
      return response.text();
    } catch (err) {
      lastErr = err;
      const msg = err?.message ? err.message.toLowerCase() : String(err).toLowerCase();
      const shouldRotate =
        msg.includes('429') ||
        msg.includes('quota') ||
        msg.includes('rate limit') ||
        msg.includes('api key not valid') ||
        msg.includes('api_key_invalid') ||
        msg.includes('invalid api key') ||
        msg.includes('unauthorized') ||
        msg.includes('permission') ||
        msg.includes('403') ||
        msg.includes('401');
      if (shouldRotate) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('Gemini request failed');
}
async function watchMeetingEnd(page) {
  const joinTime = Date.now();
  const GRACE_WAIT_MS = 5 * 60 * 1000;
  let graceEndedLogged = false;
  let meetingStarted = false;
  let aloneSince = null;
  while (true) {
    try {
      const ended = await page.evaluate(() => {
        const bodyText = document.body ? (document.body.innerText || '') : '';
        if (bodyText.includes('You left the meeting')) return true;
        const leaveBtn = document.querySelector("button[aria-label*='Leave'], button[data-tooltip*='Leave'], div[role='button'][aria-label*='Leave']");
        if (!leaveBtn) return true;
        return false;
      });
      if (ended) break;
      // Additional alone detection: explicit participant elements or page text signals
      const status = await page.evaluate(() => {
        const countA = document.querySelectorAll('[data-participant-id]').length;
        const countB = document.querySelectorAll('div[role="listitem"]').length;
        const participants = Math.max(countA, countB);
        const bodyText = document.body ? (document.body.innerText || '') : '';
        const textAlone = bodyText.includes("You're the only one here") || bodyText.includes('No one else is in this meeting');
        return { participants, textAlone };
      });
      const participants = status.participants;
      const alone = (participants <= 1) || status.textAlone;

      if (!meetingStarted && participants >= 2) {
        meetingStarted = true;
        aloneSince = null;
        console.log('[Bot] Meeting started — participants joined');
      }

      if (alone) {
        const elapsed = Date.now() - joinTime;
        if (!meetingStarted && elapsed < GRACE_WAIT_MS) {
          if (!aloneSince) aloneSince = Date.now();
          console.log('[Bot] Waiting for participants (grace period)…');
          await new Promise(r => setTimeout(r, 10000));
          continue;
        } else if (!meetingStarted && !graceEndedLogged) {
          console.log('[Bot] Grace period ended — monitoring participants');
          graceEndedLogged = true;
          console.log('[Bot] Grace period ended — no participants — exiting meeting');
          try {
            const leave = await page.$("button[aria-label*='Leave call'], button[aria-label*='End call']");
            if (leave) {
              console.log('[Bot] Leaving meeting automatically');
              await leave.click();
            }
          } catch (_) {}
          break;
        }
        if (meetingStarted) {
          console.log('[Bot] Participants left — exiting meeting');
          try {
            const leave = await page.$("button[aria-label*='Leave call'], button[aria-label*='End call']");
            if (leave) {
              console.log('[Bot] Leaving meeting automatically');
              await leave.click();
            }
          } catch (_) {}
          break;
        }
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 10000));
  }
}

function generateTasksHtml(tasks) {
  const items = (tasks || []).map(t => {
    const title = t.title || '';
    const desc = t.description || '';
    const owner = t.owner || '';
    const deadline = t.deadline || '';
    return `<div class="card"><div class="title">${title}</div><div>${desc}</div><div class="meta"><span class="badge">${owner || 'Unassigned'}</span><span class="deadline">${deadline}</span></div></div>`;
  }).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Meeting Tasks</title><style>body{font-family:Arial,sans-serif;padding:24px;background:#fafafa}h1{margin:0 0 12px} .grid{display:grid;grid-template-columns:1fr;gap:12px} .card{border:1px solid #ddd;border-radius:8px;padding:12px;background:#fff} .title{font-weight:600;margin-bottom:6px} .badge{display:inline-block;padding:4px 8px;border-radius:999px;background:#eef;color:#225;font-size:12px} .deadline{font-weight:700;margin-left:8px}</style></head><body><h1>Meeting Tasks</h1><div class="grid">${items}</div></body></html>`;
  return html;
}

function generateTasksText(tasks) {
  const lines = [];
  lines.push('=====================================');
  lines.push('MEETING TASKS REPORT');
  lines.push('====================');
  lines.push('');
  let idx = 1;
  for (const t of (tasks || [])) {
    lines.push(`Task ${idx}`);
    lines.push(`Title      : ${t.title || ''}`);
    lines.push(`Description: ${t.description || ''}`);
    lines.push(`Owner      : ${t.owner || ''}`);
    lines.push(`Deadline   : ${t.deadline || ''}`);
    lines.push(`Status     : Pending`);
    lines.push('');
    lines.push('---');
    lines.push('');
    idx += 1;
  }
  lines.push('=====================================');
  return lines.join('\n');
}
