//! Наблюдение за программой Pospoint на этом компьютере (только Windows).
//!
//! Зачем. Pospoint принимает чеки на 127.0.0.1:6461, пока включён «Режим
//! интеграции». Бывает, что переключатель стоит «включено», а сервер после
//! запуска не поднялся; после входа по паролю Pospoint выключает режим сам.
//! Касса тогда не может пробить ни одного чека (Хазрати Имом 17.11 и 15.12).
//!
//! Команды:
//!   - `pospoint_probe_raw` — снимок системы: кто слушает TCP-порты
//!     (`netstat -ano`), какие программы запущены (`tasklist /V`), сколько
//!     секунд работает компьютер. Разбор и выводы — в TypeScript
//!     (`src/lib/epos/pospoint-probe.ts`), там же тесты.
//!   - `pospoint_ui` — Windows UI Automation по окну Pospoint: найти
//!     переключатель «Режим интеграции», узнать состояние, переключить.
//!     Это то же, что кассир делает мышью.
//!
//! Безопасность. Команды не принимают путей и кода: номера процессов и порт
//! (числа), режим из фиксированного списка и описание найденного элемента
//! (имя, id, тип) — эти строки попадают в скрипт только как base64 внутри
//! одинарных кавычек и служат лишь для сравнения. Скрипт PowerShell зашит в
//! программу, идёт открытым текстом через `-Command` (без -EncodedCommand и
//! без смены политики выполнения — их ловят антивирусы).

use serde::{Deserialize, Serialize};

/// Сырые ответы системных команд. Пустые строки — команда не сработала.
#[derive(Serialize, Default)]
pub struct RawProbe {
    /// false — не Windows: наблюдать нечем, касса работает как раньше.
    pub supported: bool,
    pub netstat: String,
    pub tasklist: String,
    /// Сколько секунд работает компьютер (с последнего включения).
    pub uptime_sec: Option<u64>,
    /// Что не удалось (для журнала).
    pub error: Option<String>,
}

/// Элемент, найденный режимом `find`: последующие нажатия — только по нему.
#[derive(Deserialize, Clone, Debug, Default)]
pub struct UiTarget {
    pub name: String,
    pub aid: String,
    #[serde(rename = "type")]
    pub ctype: String,
}

/// Режимы UI Automation — только эти, остальное отвергаем.
const UI_MODES: [&str; 4] = ["find", "on", "off", "invoke"];

/// Сколько номеров процессов принимаем (защита от мусора).
const MAX_PIDS: usize = 16;

/// Длина строк описания элемента (в скрипте имя режется до 80, id — до 60).
const MAX_TARGET_LEN: usize = 200;

#[tauri::command]
pub async fn pospoint_probe_raw() -> RawProbe {
    tauri::async_runtime::spawn_blocking(probe_blocking)
        .await
        .unwrap_or_else(|e| RawProbe {
            supported: cfg!(windows),
            error: Some(format!("probe task failed: {e}")),
            ..Default::default()
        })
}

#[tauri::command]
pub async fn pospoint_ui(
    pids: Vec<u32>,
    mode: String,
    port: u16,
    target: Option<UiTarget>,
) -> Result<String, String> {
    let script = build_ui_script(&pids, &mode, port, target.as_ref())?;
    tauri::async_runtime::spawn_blocking(move || run_ui_script(&script))
        .await
        .map_err(|e| format!("ui task failed: {e}"))?
}

/// Скрипт с подставленными параметрами. Числа печатаем сами, режим — из
/// списка, строки описания — base64 (только [A-Za-z0-9+/=]) в одинарных кавычках.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_ui_script(pids: &[u32], mode: &str, port: u16, target: Option<&UiTarget>) -> Result<String, String> {
    if !UI_MODES.contains(&mode) {
        return Err(format!("unknown mode: {mode}"));
    }
    if pids.len() > MAX_PIDS {
        return Err(format!("too many pids: {}", pids.len()));
    }
    if port == 0 {
        return Err("port 0".to_string());
    }
    if let Some(t) = target {
        for s in [&t.name, &t.aid, &t.ctype] {
            if s.chars().count() > MAX_TARGET_LEN {
                return Err("target too long".to_string());
            }
        }
    }
    let list = pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    let b64 = |s: &str| base64_encode(s.as_bytes());
    let (has, name, aid, ctype) = match target {
        Some(t) => ("$true", b64(&t.name), b64(&t.aid), b64(&t.ctype)),
        None => ("$false", String::new(), String::new(), String::new()),
    };
    Ok(format!(
        "$Pids = @({list})\n$Mode = '{mode}'\n$Port = {port}\n$HasTarget = {has}\n\
         $TName = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{name}'))\n\
         $TAid = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{aid}'))\n\
         $TType = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{ctype}'))\n\
         {UI_SCRIPT_BODY}"
    ))
}

/// Аргументы powershell.exe: скрипт открытым текстом одним аргументом.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn powershell_args(script: &str) -> Vec<String> {
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-Command".to_string(),
        script.to_string(),
    ]
}

/// Обычный base64 (RFC 4648, с `=`). Своя реализация — ради одной строки
/// не тянем зависимость.
pub fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { ALPHABET[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { ALPHABET[(n & 63) as usize] as char } else { '=' });
    }
    out
}

// ── Windows ───────────────────────────────────────────────────────────────

#[cfg(windows)]
mod win {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// Не показывать чёрное окно консоли на кассе.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount64() -> u64;
        fn GetOEMCP() -> u32;
    }

    pub fn uptime_sec() -> u64 {
        // SAFETY: функция без аргументов, всегда доступна в kernel32.
        unsafe { GetTickCount64() / 1000 }
    }

    /// Полный путь к системной программе — не ищем по PATH.
    pub fn system_exe(rel: &str) -> String {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        format!("{root}\\System32\\{rel}")
    }

    /// Вывод консольных программ — в OEM-кодировке (на русской Windows CP866).
    fn decode_oem(bytes: &[u8]) -> String {
        // SAFETY: функция без аргументов, всегда доступна в kernel32.
        let cp = unsafe { GetOEMCP() };
        if cp == 866 {
            let (text, _, _) = encoding_rs::IBM866.decode(bytes);
            text.into_owned()
        } else {
            String::from_utf8_lossy(bytes).into_owned()
        }
    }

    /// Запустить без окна, дождаться не дольше `timeout`. stderr не читаем.
    pub fn run_hidden<S: AsRef<std::ffi::OsStr>>(
        exe: &str,
        args: &[S],
        timeout: Duration,
        oem: bool,
    ) -> Result<String, String> {
        let mut child = Command::new(exe)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("{exe}: {e}"))?;
        let mut stdout = child.stdout.take().ok_or_else(|| format!("{exe}: no stdout"))?;
        // Читаем в отдельном потоке: иначе большой вывод забьёт канал и
        // программа никогда не завершится.
        let reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.read_to_end(&mut buf);
            buf
        });
        let started = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if started.elapsed() > timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!("{exe}: timeout"));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("{exe}: {e}")),
            }
        }
        let buf = reader.join().map_err(|_| format!("{exe}: reader failed"))?;
        Ok(if oem { decode_oem(&buf) } else { String::from_utf8_lossy(&buf).into_owned() })
    }
}

#[cfg(windows)]
fn probe_blocking() -> RawProbe {
    use std::time::Duration;
    let mut errors: Vec<String> = Vec::new();
    let netstat = win::run_hidden(&win::system_exe("netstat.exe"), &["-ano"], Duration::from_secs(10), true)
        .unwrap_or_else(|e| {
            errors.push(e);
            String::new()
        });
    let tasklist = win::run_hidden(
        &win::system_exe("tasklist.exe"),
        &["/V", "/FO", "CSV", "/NH"],
        Duration::from_secs(15),
        true,
    )
    .unwrap_or_else(|e| {
        errors.push(e);
        String::new()
    });
    RawProbe {
        supported: true,
        netstat,
        tasklist,
        uptime_sec: Some(win::uptime_sec()),
        error: if errors.is_empty() { None } else { Some(errors.join("; ")) },
    }
}

#[cfg(not(windows))]
fn probe_blocking() -> RawProbe {
    RawProbe::default()
}

#[cfg(windows)]
fn run_ui_script(script: &str) -> Result<String, String> {
    use std::time::Duration;
    let out = win::run_hidden(
        &win::system_exe("WindowsPowerShell\\v1.0\\powershell.exe"),
        &powershell_args(script),
        Duration::from_secs(30),
        false,
    )?;
    let trimmed = out.trim().trim_start_matches('\u{feff}').to_string();
    if trimmed.is_empty() {
        return Err("powershell: empty output".to_string());
    }
    Ok(trimmed)
}

#[cfg(not(windows))]
fn run_ui_script(_script: &str) -> Result<String, String> {
    Err("unsupported: not windows".to_string())
}

/// Тело скрипта UI Automation (Windows PowerShell 5.1, .NET Framework).
///
/// Ищет окна Pospoint (по номерам процессов или по заголовку, начинающемуся
/// с «Pospoint»; окна браузеров, Проводника, мессенджеров и самой кассы — нет),
/// в них — элементы, у которых в имени или подсказке «интеграц» / «integra».
/// Нажимать можно только переключаемое или нажимаемое; с описанием цели
/// (`$HasTarget`) — только точно его. Режимы: find — найти и описать;
/// on / off — привести переключатель в это состояние (у кнопки без
/// состояния — нажать); invoke — нажать. Перед off и invoke ещё раз смотрит,
/// не слушается ли порт: слушается — ничего не трогает (`port-listening`).
///
/// Без двойных кавычек (идёт аргументом командной строки) и только ASCII
/// (кириллица — через \uXXXX в регулярном выражении). Вывод — одна строка
/// JSON только из ASCII (не-ASCII → \uXXXX).
const UI_SCRIPT_BODY: &str = r#"
$ErrorActionPreference = 'Stop'
$out = [ordered]@{ ok = $false; mode = $Mode; windows = @(); candidates = @(); sample = @(); action = 'none' }
function Short([string]$s, [int]$n) { if ($null -eq $s) { return '' }; $s = $s.Trim(); if ($s.Length -gt $n) { return $s.Substring(0, $n) }; return $s }
function PatternOf($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { return 'toggle' }
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { return 'invoke' }
  return 'none'
}
function Describe($e) {
  $c = $e.Current
  $tp = $null
  $pattern = PatternOf $e
  $state = $null
  if ($pattern -eq 'toggle') {
    if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $state = $tp.Current.ToggleState.ToString().ToLower() }
  }
  return [ordered]@{
    name = (Short $c.Name 80); help = (Short $c.HelpText 80); type = $c.ControlType.ProgrammaticName
    aid = (Short $c.AutomationId 60); enabled = $c.IsEnabled; offscreen = $c.IsOffscreen
    pattern = $pattern; state = $state
  }
}
function IsTarget($e) {
  if (-not $HasTarget) { return $true }
  $c = $e.Current
  return ((Short $c.Name 80) -ceq $TName) -and ((Short $c.AutomationId 60) -ceq $TAid) -and ($c.ControlType.ProgrammaticName -ceq $TType)
}
# Is anything listening on the Pospoint port right now? Pure .NET, no WMI.
# Windows always has some listeners (RPC 135...): none visible = cannot tell.
function PortListening([int]$p) {
  $all = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  if ($null -eq $all -or $all.Count -eq 0) { throw 'no TCP listeners visible' }
  return (@($all | Where-Object { $_.Port -eq $p }).Count -gt 0)
}
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  # PowerShell does not load the client-side providers by itself: classic
  # controls then look like a bare Pane without toggle/invoke patterns.
  # Must go through reflection: a direct call from PowerShell 5.1 throws
  # NullReferenceException inside ProxyManager.LoadDefaultProxies.
  try {
    $prov = [System.Reflection.Assembly]::LoadWithPartialName('UIAutomationClientsideProviders')
    $reg = [System.Windows.Automation.ClientSettings].GetMethod('RegisterClientSideProviderAssembly')
    [void]$reg.Invoke($null, [object[]]@($prov.GetName()))
  } catch { }
  $AE = [System.Windows.Automation.AutomationElement]
  $Scope = [System.Windows.Automation.TreeScope]
  $AnyCond = [System.Windows.Automation.Condition]::TrueCondition
  # Title must START with Pospoint; windows of browsers, Explorer, messengers
  # and this till app never count (a browser tab about Pospoint is not Pospoint),
  # nor does the Pospoint installer: it must not be clicked during an update.
  # Keep in sync with NOT_POSPOINT_RX in src/lib/epos/pospoint-probe.ts.
  $titleRx = '(?i)^\s*(pos\s*point|mob(ile?)?\s*kassa)'
  $notRx = '(?i)^(chrome|msedge|firefox|opera|browser|iexplore|brave|vivaldi|yandex|telegram|explorer|notepad|winword|excel|toolbox[ _-]?fiscal|epos[ _-]?fiscal|pos\s*point.*(setup|install|updat).*)$'
  $intRx = '(?i)\u0438\u043d\u0442\u0435\u0433\u0440\u0430\u0446|integra'
  $wins = @()
  foreach ($w in $AE::RootElement.FindAll($Scope::Children, $AnyCond)) {
    try {
      $wc = $w.Current
      $pn = ''
      try { $pn = [System.Diagnostics.Process]::GetProcessById($wc.ProcessId).ProcessName } catch { }
      if ($pn -match $notRx) { continue }
      if (($Pids -contains $wc.ProcessId) -or ($wc.Name -match $titleRx)) { $wins += $w }
    } catch { }
  }
  $found = New-Object 'System.Collections.Generic.List[object]'
  $all = New-Object 'System.Collections.Generic.List[object]'
  foreach ($w in $wins) {
    try {
      $wc = $w.Current
      $pname = ''
      try { $pname = [System.Diagnostics.Process]::GetProcessById($wc.ProcessId).ProcessName } catch { }
      $out.windows += [ordered]@{ pid = $wc.ProcessId; title = (Short $wc.Name 80); process = $pname }
      # Some UI toolkits (Flutter) build the accessibility tree lazily: if it is
      # almost empty, wait a moment and look again.
      $items = $w.FindAll($Scope::Descendants, $AnyCond)
      if ($items.Count -lt 5) { Start-Sleep -Milliseconds 1500; $items = $w.FindAll($Scope::Descendants, $AnyCond) }
      $n = 0
      foreach ($e in $items) {
        $n++
        if ($n -gt 3000) { break }
        # An element may vanish while we read it: skip it, keep the rest.
        try {
          $ec = $e.Current
          $all.Add($e)
          $label = ('' + $ec.Name + ' ' + $ec.HelpText)
          if ($label -match $intRx) { $found.Add($e) }
        } catch { }
      }
    } catch { }
  }
  $described = New-Object 'System.Collections.Generic.List[object]'
  $actionable = New-Object 'System.Collections.Generic.List[object]'
  foreach ($e in $found) {
    try {
      $d = Describe $e
      $described.Add($d)
      if ($d.pattern -ne 'none' -and (IsTarget $e)) { $actionable.Add($e) }
    } catch { }
  }
  # .ToArray(), not @($list): Windows PowerShell 5.1 throws 'Argument types do
  # not match' when a generic List[object] is wrapped in @().
  $out.candidates = $described.ToArray()
  # Act only on something that can be switched or pressed; a text label
  # next to an unnamed switch is not a candidate to act on.
  if ($actionable.Count -ne 1) {
    # For diagnostics: what buttons and switches are visible in the window.
    $kinds = 'ControlType.Button|ControlType.CheckBox|ControlType.RadioButton|ControlType.MenuItem|ControlType.Hyperlink|ControlType.TabItem|ControlType.Image'
    $smp = New-Object 'System.Collections.Generic.List[object]'
    foreach ($e in $all) {
      if ($smp.Count -ge 40) { break }
      try { if ($e.Current.ControlType.ProgrammaticName -match $kinds) { $smp.Add((Describe $e)) } } catch { }
    }
    $out.sample = $smp.ToArray()
  } elseif ($Mode -ne 'find') {
    $el = $actionable[0]
    if (-not $el.Current.IsEnabled) {
      $out.action = 'disabled'
    } elseif (($Mode -eq 'off' -or $Mode -eq 'invoke') -and (PortListening $Port)) {
      # Pospoint is serving receipts right now: never switch it off.
      $out.action = 'port-listening'
    } else {
      $tp = $null; $ip = $null
      $hasToggle = $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)
      $hasInvoke = $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)
      if ($Mode -eq 'invoke') {
        if ($hasInvoke) { $ip.Invoke(); $out.action = 'invoked' }
        elseif ($hasToggle) { $tp.Toggle(); $out.action = 'toggled' }
        else { $out.action = 'no-pattern' }
      } elseif ($hasToggle) {
        $want = 'On'
        if ($Mode -eq 'off') { $want = 'Off' }
        if ($tp.Current.ToggleState.ToString() -eq $want) { $out.action = 'already-' + $Mode }
        else { $tp.Toggle(); $out.action = 'toggled-' + $Mode }
      } elseif ($hasInvoke) {
        $ip.Invoke(); $out.action = 'invoked'
      } else {
        $out.action = 'no-pattern'
      }
      Start-Sleep -Milliseconds 300
      # The action is done; failing to re-read the element must not hide that.
      try { $out.after = Describe $el } catch { }
    }
  }
  $out.ok = $true
} catch {
  $out.error = '' + $_.Exception.Message
}
$json = $out | ConvertTo-Json -Compress -Depth 6
$json = [regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
[Console]::Out.Write($json)
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        // «Режим интеграции» в UTF-8 → base64 без кавычек и кириллицы
        let b = base64_encode("Режим интеграции".as_bytes());
        assert!(b.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '='));
    }

    #[test]
    fn script_takes_only_numbers_known_modes_and_base64_target() {
        let s = build_ui_script(&[12, 3456], "on", 6461, None).unwrap();
        assert!(s.starts_with("$Pids = @(12,3456)\n$Mode = 'on'\n$Port = 6461\n$HasTarget = $false\n"));
        assert!(build_ui_script(&[], "find", 6461, None).unwrap().starts_with("$Pids = @()\n$Mode = 'find'\n"));
        assert!(build_ui_script(&[1], "rm -rf", 6461, None).is_err());
        assert!(build_ui_script(&[1], "on'; Stop-Computer; '", 6461, None).is_err());
        assert!(build_ui_script(&[1; 17], "find", 6461, None).is_err());
        assert!(build_ui_script(&[1], "find", 0, None).is_err());

        // Описание цели с кавычками и «кодом» — только base64, в скрипт как текст не попадает.
        let evil = UiTarget { name: "x'); Stop-Computer; ('".into(), aid: "\"".into(), ctype: "ControlType.Button".into() };
        let s = build_ui_script(&[1], "off", 6461, Some(&evil)).unwrap();
        assert!(s.contains("$HasTarget = $true"));
        assert!(!s.contains("Stop-Computer"));
        assert!(s.contains(&format!("FromBase64String('{}')", base64_encode(evil.name.as_bytes()))));
        let long = UiTarget { name: "a".repeat(201), ..Default::default() };
        assert!(build_ui_script(&[1], "on", 6461, Some(&long)).is_err());
    }

    #[test]
    fn script_is_safe_as_one_command_line_argument() {
        // Скрипт идёт аргументом -Command: двойные кавычки ломают разбор
        // командной строки powershell.exe — их быть не должно ни в теле, ни
        // в шапке (с любой целью).
        let t = UiTarget { name: "Режим интеграции".into(), aid: "integration".into(), ctype: "ControlType.Button".into() };
        for s in [
            build_ui_script(&[1, 2], "find", 6461, None).unwrap(),
            build_ui_script(&[1], "off", 6461, Some(&t)).unwrap(),
        ] {
            assert!(!s.contains('"'), "double quote in script");
            assert!(s.is_ascii(), "non-ASCII in script");
            assert!(s.len() < 30_000, "command line too long: {}", s.len());
        }
        // $True в PowerShell — встроенная константа, переопределить нельзя.
        assert!(!UI_SCRIPT_BODY.to_lowercase().contains("$true ="));
        let a = powershell_args("x");
        assert_eq!(a, vec!["-NoProfile", "-NonInteractive", "-Command", "x"]);
        assert!(!a.iter().any(|x| x.eq_ignore_ascii_case("-EncodedCommand") || x.eq_ignore_ascii_case("Bypass")));
    }

    #[test]
    fn script_checks_port_before_switching_off() {
        assert!(UI_SCRIPT_BODY.contains("($Mode -eq 'off' -or $Mode -eq 'invoke') -and (PortListening $Port)"));
        assert!(UI_SCRIPT_BODY.contains("GetActiveTcpListeners()"));
    }

    #[test]
    fn script_never_wraps_generic_lists_in_array_operator() {
        // Windows PowerShell 5.1 на `@($list)` от List[object] падает с «Типы
        // аргумента не совпадают»: с 0.13.5 по 0.13.6 самопочинка из-за этого
        // не работала ни на одной кассе.
        for name in ["found", "all", "described", "actionable", "smp"] {
            assert!(
                UI_SCRIPT_BODY.contains(&format!("${name} = New-Object 'System.Collections.Generic.List[object]'")),
                "list ${name} renamed: update this test"
            );
            assert!(!UI_SCRIPT_BODY.contains(&format!("@(${name})")), "@(${name})");
        }
    }

    /// Скрипт в настоящем Windows PowerShell 5.1 (идёт в dev-build на Windows).
    #[cfg(windows)]
    mod on_windows {
        use super::*;
        use std::os::windows::process::CommandExt;
        use std::process::{Child, Command};
        use std::time::Duration;

        const PORT: u16 = 64613;

        fn run(pids: &[u32], mode: &str, target: Option<&UiTarget>) -> serde_json::Value {
            let out = run_ui_script(&build_ui_script(pids, mode, PORT, target).unwrap()).unwrap();
            println!("{mode}: {out}");
            serde_json::from_str(&out).unwrap()
        }

        struct Window(Child);
        impl Drop for Window {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        /// Окно «Pospoint» с переключателем «Режим интеграции».
        fn fake_pospoint() -> Window {
            let script = "Add-Type -AssemblyName System.Windows.Forms; \
                $f = New-Object System.Windows.Forms.Form; $f.Text = 'Pospoint'; \
                $c = New-Object System.Windows.Forms.CheckBox; $c.Name = 'integration'; $c.AutoSize = $true; \
                $c.Text = [regex]::Unescape('\\u0420\\u0435\\u0436\\u0438\\u043c \\u0438\\u043d\\u0442\\u0435\\u0433\\u0440\\u0430\\u0446\\u0438\\u0438'); \
                $f.Controls.Add($c); [System.Windows.Forms.Application]::Run($f)";
            let child = Command::new(win::system_exe("WindowsPowerShell\\v1.0\\powershell.exe"))
                .args(["-NoProfile", "-STA", "-Command", script])
                .creation_flags(0x0800_0000)
                .spawn()
                .unwrap();
            Window(child)
        }

        // Один тест, а не два: оба смотрят на окна одного рабочего стола.
        #[test]
        fn script_finds_and_switches_integration_mode() {
            // Окна Pospoint нет: скрипт отработал и ничего не нашёл.
            let r = run(&[], "find", None);
            assert_eq!(r["ok"], true, "{r}");
            assert!(r["error"].is_null(), "{r}");
            assert_eq!(r["candidates"].as_array().unwrap().len(), 0, "{r}");

            let w = fake_pospoint();
            let pid = [w.0.id()];
            let mut r = serde_json::Value::Null;
            for _ in 0..15 {
                std::thread::sleep(Duration::from_secs(2));
                r = run(&pid, "find", None);
                if r["windows"].as_array().map_or(0, |a| a.len()) > 0 {
                    break;
                }
            }
            assert_eq!(r["ok"], true, "{r}");
            let c = r["candidates"].as_array().unwrap();
            assert_eq!(c.len(), 1, "{r}");
            assert_eq!(c[0]["name"], "Режим интеграции");
            assert_eq!(c[0]["pattern"], "toggle");
            assert_eq!(c[0]["state"], "off");
            let t = UiTarget {
                name: c[0]["name"].as_str().unwrap().into(),
                aid: c[0]["aid"].as_str().unwrap().into(),
                ctype: c[0]["type"].as_str().unwrap().into(),
            };
            let on = run(&pid, "on", Some(&t));
            assert_eq!(on["action"], "toggled-on", "{on}");
            assert_eq!(on["after"]["state"], "on", "{on}");
            let off = run(&pid, "off", Some(&t));
            assert_eq!(off["action"], "toggled-off", "{off}");
            assert_eq!(off["after"]["state"], "off", "{off}");
        }

        #[test]
        fn probe_sees_ports_and_processes() {
            let p = probe_blocking();
            assert!(p.supported);
            assert!(p.netstat.contains("0.0.0.0:0"), "{}", p.netstat);
            assert!(p.tasklist.contains(".exe"), "{}", p.tasklist);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn not_windows_reports_unsupported() {
        let p = probe_blocking();
        assert!(!p.supported);
        assert!(run_ui_script("x").is_err());
    }
}
