const { fetchUpcomingMeetEvents } = require('../calendar/fetchEvents');

function parseDateSafe(s) {
  try {
    return new Date(s);
  } catch (_) {
    return null;
  }
}

function startMeetingScheduler({ fetchIntervalMs = 60000, triggerJoin, onTick }) {
  const joined = new Set();
async function tick() {
  try {
    if (typeof onTick === 'function') {
      try { onTick(); } catch (_) {}
    } else {
      console.log('[Scheduler] Tick — checking meetings...');
    }

    const events = await fetchUpcomingMeetEvents();

      console.log('[Scheduler] Meetings fetched:', events);

    for (const ev of events) {
        const eventTimeMs = new Date(ev.startTime).getTime();
        if (!Number.isFinite(eventTimeMs)) continue;
        console.log('[Scheduler] EventTime:', new Date(ev.startTime).toString());
        console.log('[Scheduler] NowTime:', new Date().toString());
        const joinAt = eventTimeMs - (2 * 60 * 1000);
        const nowMs = Date.now();
        if (nowMs >= joinAt) {
        if (joined.has(ev.id)) continue;
        joined.add(ev.id);

        console.log('[Scheduler] Auto joining:', ev.title);

        try {
          await triggerJoin(ev.meetLink);
        } catch (err) {
          console.error('[Scheduler] Join trigger failed:', err.message);
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] Tick error:', err.message);
  }
}
  tick();
  const timer = setInterval(tick, fetchIntervalMs);
  return { stop: () => clearInterval(timer) };
}

module.exports = { startMeetingScheduler };
