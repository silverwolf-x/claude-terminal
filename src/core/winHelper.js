// Windows alert helper (pure: script and protocol, no I/O). One long-lived Windows PowerShell does
// what used to start a fresh powershell.exe each time (~1 s apiece): play a sound, show / withdraw a
// toast, speak, and hold off idle sleep. It is Windows PowerShell 5.1 on purpose: PowerShell 7 cannot
// load the WinRT toast API.
//
// Protocol, one line each way:
//   host → helper  `<id> <base64 of UTF-8 JSON request>`   (ASCII only, so no console code page issues)
//   helper → host  `ready <ms>` once, then `<id> ok <ms>` or `<id> err <message>` per request
// The helper exits when its stdin closes, which also releases the sleep block (it is per thread).

/** ES_CONTINUOUS | ES_SYSTEM_REQUIRED: no ES_DISPLAY_REQUIRED, so the screen may still turn off. */
const ES_AWAKE = 2147483649;
const ES_CONTINUOUS = 2147483648;

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8', // error replies in the system language stay readable
  '$sw = [Diagnostics.Stopwatch]::StartNew()',
  'Add-Type -AssemblyName PresentationCore',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
  "$k = Add-Type -Name H -Namespace ClaudeTerminal -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
  '$players = New-Object System.Collections.ArrayList',
  // Pay the first-use costs now, not on the first alert: the module behind ConvertFrom-Json (~0.2 s)
  // and the first MediaPlayer (~0.13 s).
  "[void]('{}' | ConvertFrom-Json)",
  '[void](New-Object System.Windows.Media.MediaPlayer)',
  '$voice = $null',
  '[Console]::Out.WriteLine("ready $($sw.ElapsedMilliseconds)")',
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  "  $id, $b64 = $line -split ' ', 2",
  '  $t = [Diagnostics.Stopwatch]::StartNew()',
  '  try {',
  '    $c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) | ConvertFrom-Json',
  '    switch ($c.op) {',
  "      'play' {",
  // Finished players are closed; the live ones are referenced so they are not collected mid-sound.
  '        foreach ($o in @($players)) { if ($o.At -lt (Get-Date).AddMinutes(-2)) { $o.P.Close(); [void]$players.Remove($o) } }',
  '        $p = New-Object System.Windows.Media.MediaPlayer',
  '        $p.Open([Uri]$c.file); $p.Volume = [double]$c.volume; $p.Play()',
  '        [void]$players.Add(@{ P = $p; At = Get-Date })',
  '      }',
  "      'notify' {",
  '        $x = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '        $x.LoadXml($c.xml)',
  '        $n = [Windows.UI.Notifications.ToastNotification]::new($x)',
  '        $n.Tag = $c.tag; $n.Group = $c.group',
  '        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($c.aumid).Show($n)',
  '      }',
  "      'remove' { [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($c.tag, $c.group, $c.aumid) }",
  "      'speak' {",
  '        if ($null -eq $voice) { Add-Type -AssemblyName System.Speech; $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer }',
  '        [void]$voice.SpeakAsync([string]$c.text)',
  '      }',
  `      'awake' { if ($c.on) { [void]$k::SetThreadExecutionState([uint32]${ES_AWAKE}) } else { [void]$k::SetThreadExecutionState([uint32]${ES_CONTINUOUS}) } }`,
  "      default { throw \"unknown op $($c.op)\" }",
  '    }',
  '    [Console]::Out.WriteLine("$id ok $($t.ElapsedMilliseconds)")',
  "  } catch { [Console]::Out.WriteLine(\"$id err \" + ($_.Exception.Message -replace '\\s+', ' ')) }",
  '}',
].join('\n');

/** The process to start: Windows PowerShell, script passed encoded (no quoting issues, no profile). */
function command() {
  return {
    cmd: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
  };
}

/** @param {number} id @param {object} req */
function encode(id, req) {
  return `${id} ${Buffer.from(JSON.stringify(req), 'utf-8').toString('base64')}\n`;
}

/**
 * @param {string} line one line of helper output
 * @returns {{ready: number} | {id: number, ok: boolean, ms?: number, error?: string} | null}
 */
function parseReply(line) {
  const s = String(line).trim();
  let m = /^ready (\d+)$/.exec(s);
  if (m) return { ready: Number(m[1]) };
  m = /^(\d+) ok (\d+)$/.exec(s);
  if (m) return { id: Number(m[1]), ok: true, ms: Number(m[2]) };
  m = /^(\d+) err (.*)$/.exec(s);
  if (m) return { id: Number(m[1]), ok: false, error: m[2] };
  return null;
}

module.exports = { SCRIPT, ES_AWAKE, ES_CONTINUOUS, command, encode, parseReply };
