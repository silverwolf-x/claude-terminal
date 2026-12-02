// Builds platform-specific shell commands for sounds and speech (notifications: core/desktopNotify).
const MAC_SOUNDS = ['Basso', 'Blow', 'Bottle', 'Frog', 'Funk', 'Glass', 'Hero', 'Morse', 'Ping', 'Pop', 'Purr', 'Sosumi', 'Submarine', 'Tink'];

const WIN_DEFAULTS = {
  done: 'C:\\Windows\\Media\\Windows Notify System Generic.wav',
  attention: 'C:\\Windows\\Media\\Windows Exclamation.wav',
};
const LINUX_DEFAULTS = {
  done: '/usr/share/sounds/freedesktop/stereo/complete.oga',
  attention: '/usr/share/sounds/freedesktop/stereo/dialog-warning.oga',
};

/**
 * @param {string} script
 * @param {'powershell'|'pwsh'} [exe] pwsh (PowerShell 7) plays a sound ~5x sooner (0.3 s vs 1.5 s), but
 *   can't show toasts and hangs in System.Speech
 */
function psEncoded(script, exe = 'powershell') {
  return `${exe} -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** The file a Windows alert sound plays: the custom one, else the system sound for its kind. */
function winSoundFile(kind, file) {
  return file || WIN_DEFAULTS[kind] || WIN_DEFAULTS.done;
}

/**
 * @param {{platform: string, kind: 'done'|'attention', file?: string, name?: string, volume: number, ps?: 'powershell'|'pwsh'}} o
 *   volume 0..1; ps: which PowerShell runs it on Windows
 */
function buildPlayCommand({ platform, kind, file, name, volume, ps }) {
  const v = Math.max(0, Math.min(1, volume));
  if (platform === 'darwin') {
    const target = file || `/System/Library/Sounds/${MAC_SOUNDS.includes(name) ? name : 'Glass'}.aiff`;
    return `afplay -v ${v.toFixed(2)} ${shQuote(target)}`;
  }
  if (platform === 'win32') {
    const target = winSoundFile(kind, file);
    return psEncoded([
      'Add-Type -AssemblyName PresentationCore',
      '$p = New-Object System.Windows.Media.MediaPlayer',
      `$p.Open([Uri]${psQuote(target)})`,
      `$p.Volume = ${v.toFixed(2)}`,
      '$p.Play()',
      '$t = 0; while (-not $p.NaturalDuration.HasTimeSpan -and $t -lt 20) { Start-Sleep -Milliseconds 100; $t++ }',
      'if ($p.NaturalDuration.HasTimeSpan) { Start-Sleep -Milliseconds ([int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 100) } else { Start-Sleep 2 }',
    ].join('; '), ps);
  }
  const q = shQuote(file || LINUX_DEFAULTS[kind] || LINUX_DEFAULTS.done);
  return `paplay --volume=${Math.round(v * 65536)} ${q} 2>/dev/null || pw-play --volume=${v.toFixed(2)} ${q} 2>/dev/null || aplay -q ${q} 2>/dev/null || printf '\\a'`;
}

function buildSpeakCommand(platform, text, ps) {
  if (platform === 'darwin') return `say ${shQuote(text)}`;
  if (platform === 'win32') {
    return psEncoded(`Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak(${psQuote(text)})`, ps);
  }
  return `spd-say ${shQuote(text)} 2>/dev/null || espeak ${shQuote(text)} 2>/dev/null || true`;
}

module.exports = { MAC_SOUNDS, winSoundFile, buildPlayCommand, buildSpeakCommand, psEncoded, psQuote, shQuote };
