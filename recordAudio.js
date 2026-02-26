const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

function buildFfmpegArgs({ durationSeconds, outputPath, windowsDeviceName, linuxSource }) {
  const common = [
    '-t', String(durationSeconds),
    '-acodec', 'pcm_s16le',
    '-ar', '44100',
    '-ac', '2',
    outputPath
  ];

  if (process.platform === 'win32') {
    // Use dshow with a virtual capture device (e.g., "virtual-audio-capturer")
    const device = windowsDeviceName || 'virtual-audio-capturer';
    return ['-f', 'dshow', '-i', `audio=${device}`, ...common];
  }

  // Default to PulseAudio on Linux
  const source = linuxSource || 'default';
  return ['-f', 'pulse', '-i', source, ...common];
}

function buildFfmpegArgsContinuous({ outputPath, windowsDeviceName, linuxSource }) {
  const common = [
    '-acodec', 'pcm_s16le',
    '-ar', '44100',
    '-ac', '2',
    outputPath
  ];
  if (process.platform === 'win32') {
    const device = windowsDeviceName || 'virtual-audio-capturer';
    return ['-f', 'dshow', '-i', `audio=${device}`, ...common];
  }
  const source = linuxSource || 'default';
  return ['-f', 'pulse', '-i', source, ...common];
}

function resolveFfmpegBin() {
  const envPath = process.env.FFMPEG_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\Gyan\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe'
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return 'ffmpeg';
  }
  const unixCandidates = [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/snap/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg'
  ];
  for (const p of unixCandidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'ffmpeg';
}

async function recordSystemAudio(options) {
  const { durationSeconds, outputPath } = options;
  if (!durationSeconds || durationSeconds <= 0) {
    throw new Error('durationSeconds must be a positive number');
  }
  if (!outputPath) {
    throw new Error('outputPath is required');
  }

  // Ensure parent directory exists
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const ffmpegArgs = buildFfmpegArgs(options);
  const ffmpegBin = resolveFfmpegBin();
  console.log('[Recorder] Spawning ffmpeg with args:', ffmpegArgs.join(' '));
  const child = spawn(ffmpegBin, ffmpegArgs, {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Log ffmpeg stderr output for diagnostics
  child.stderr.on('data', (chunk) => {
    const msg = chunk.toString();
    if (msg.trim()) console.log('[FFmpeg]', msg.trim());
  });

  // Wait for process to exit
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', (err) => {
      const msg = String(err && err.message || err);
      if (msg.includes('ENOENT')) {
        const hint = process.platform === 'win32'
          ? 'Set FFMPEG_PATH in .env to ffmpeg.exe (e.g., C:\\ffmpeg\\bin\\ffmpeg.exe) or add ffmpeg to PATH.'
          : 'Install ffmpeg or set FFMPEG_PATH in .env to the ffmpeg binary path.';
        reject(new Error(`ffmpeg not found. ${hint}`));
        return;
      }
      reject(err);
    });
    child.on('close', resolve);
  });

  if (exitCode !== 0) {
    throw new Error(`ffmpeg exited with code ${exitCode}`);
  }

  return { outputPath };
}

async function startContinuousRecording(options) {
  const { outputPath } = options;
  if (!outputPath) {
    throw new Error('outputPath is required');
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpegArgs = buildFfmpegArgsContinuous(options);
  const ffmpegBin = resolveFfmpegBin();
  console.log('[Recorder] Spawning ffmpeg (continuous) with args:', ffmpegArgs.join(' '));
  const child = spawn(ffmpegBin, ffmpegArgs, {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stderr.on('data', (chunk) => {
    const msg = chunk.toString();
    if (msg.trim()) console.log('[FFmpeg]', msg.trim());
  });
  const done = new Promise((resolve, reject) => {
    child.on('error', (err) => {
      const msg = String(err && err.message || err);
      if (msg.includes('ENOENT')) {
        const hint = process.platform === 'win32'
          ? 'Set FFMPEG_PATH in .env to ffmpeg.exe (e.g., C:\\ffmpeg\\bin\\ffmpeg.exe) or add ffmpeg to PATH.'
          : 'Install ffmpeg or set FFMPEG_PATH in .env to the ffmpeg binary path.';
        reject(new Error(`ffmpeg not found. ${hint}`));
        return;
      }
      reject(err);
    });
    child.on('close', resolve);
  });
  async function stop() {
    try {
      if (child.stdin && !child.killed) {
        child.stdin.write('q');
        child.stdin.end();
      }
      await done;
    } catch (_) {}
    return { outputPath };
  }
  return { outputPath, stop, done };
}

module.exports = { recordSystemAudio, startContinuousRecording };
