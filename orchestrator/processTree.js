// orchestrator/processTree.js — SEC-P0.7A (+ SEC-P0.7A-FIX1) : fondation
// d'appartenance de process-tree (Windows), isolee et testee independamment
// de tout provider ("claude"/"codex") et de Team mode. Ce module ne connait
// ni runOnce, ni server.js, ni teamService.js — il expose une primitive
// generale : lancer un processus + tous ses descendants comme UNE UNITE
// nommee (ownershipId), et arreter CETTE UNITE et seulement elle. Jamais par
// nom d'executable, jamais par PID nu, jamais par un `taskkill /IM ...`
// large (voir l'audit SEC-P0.7 et son incident documente dans
// teamService.js).
//
// Mecanisme Windows retenu : Windows Job Object (CreateJobObjectW +
// AssignProcessToJobObject), pilote via un harnais PowerShell (P/Invoke) —
// AUCUNE dependance npm/native nouvelle (le projet n'a aucune infrastructure
// de build native existante : pas de node-gyp, pas d'electron-rebuild ;
// package.json ne liste que chokidar/cross-spawn/express/ws). Le harnais
// est un script PowerShell FIXE (jamais construit a partir d'une entree
// utilisateur), transmis via `-EncodedCommand` (jamais ecrit sur disque,
// jamais de construction de ligne de commande shell a partir de donnees
// variables) ; seules `command`/`args`/`cwd`/`env`/`stdinFilePath` circulent
// en JSON via son stdin, exactement comme n'importe quel autre appel spawn()
// du projet. `stdinFilePath` (SEC-P0.7 CRITICAL FIX) est un chemin de
// FICHIER optionnel devenant le hStdInput reel du processus trackee — jamais
// du contenu arbitraire injecte dans args/command : sert a livrer un
// contenu potentiellement dangereux (ex. un prompt agent) sans jamais le
// faire transiter par une ligne de commande interpretee par cmd.exe (voir
// windowsJobLauncher.cs:BuildCommand et server.js:runOnce).
//
// L'arret reel passe par un appel EXPLICITE et VERIFIE a TerminateJobObject
// (envoye au harnais via un protocole stdin/stdout JSON), jamais par la
// simple fermeture implicite du handle du job : des essais empiriques ont
// montre que `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` ne se declenche PAS de
// facon fiable quand le processus harnais est tue de l'exterieur. Ce flag
// reste pose en filet de securite best-effort pour le seul cas ou le
// harnais meurt de facon inattendue (crash), mais n'est JAMAIS le mecanisme
// d'arret verifie de ce module.
//
// Propriete cle de conception (invariants #1/#2/#3/#9) : ce module ne
// contient AUCUN appel qui cible un PID pour le tuer. La seule primitive de
// terminaison est TerminateJobObject sur le handle du job cree pour CETTE
// execution. Les PID ne servent jamais qu'a VERIFIER un etat (vivant/mort),
// jamais a choisir une cible — une reutilisation de PID ne peut donc jamais
// provoquer la terminaison d'un processus non lie : structurellement, aucun
// chemin de code de ce module n'emet de kill-par-PID.
//
// --- SEC-P0.7A-FIX1 : distinction control-plane / data-plane -------------
//
// La revue independante SEC-P0.7A a demontre qu'un simple TIMEOUT de
// reponse JSON (control-plane) etait traite comme une preuve que le Job
// Object (data-plane, la seule capacite reelle de terminer l'arbre) etait
// perdu : le code tuait alors le harnais lui-meme, detruisant la seule
// capacite de terminaison, puis figeait l'ownership dans un etat terminal
// d'echec pour toujours — aucun retry possible, alors meme que le harnais
// (et son Job Object) etait probablement encore parfaitement utilisable.
//
// Ce module distingue desormais explicitement :
//   - un TIMEOUT de reponse (le harnais n'a pas repondu a temps a UNE
//     commande) : jamais une preuve que le harnais/job est mort. Le harnais
//     n'est JAMAIS tue sur cette seule base. L'ownership reste RECUPERABLE
//     ("stop_unconfirmed") — un stopTracked ulterieur retente sur EXACTEMENT
//     le meme harnais/job, jamais un nouveau.
//   - une mort CONFIRMEE du harnais (evenement `exit` reellement recu) :
//     seule preuve acceptee que la capacite de terminaison est perdue
//     ("ownership_lost", terminal, irrecuperable — aucun retry possible,
//     jamais compense par taskkill/PID/nom).
//
// Machine a etats : starting -> running -> stopping -> {stopped |
// stop_unconfirmed | ownership_lost}. Seuls "stopped" et "ownership_lost"
// sont terminaux. "stop_unconfirmed" autorise un nouvel appel a
// stopTracked() a re-tenter (renvoie a "stopping"), scope a l'identique
// ownershipId/harnais/job — jamais un mecanisme de repli plus large.
//
// Cote harnais : Do-Terminate ne fait plus sortir le script PowerShell tant
// que la terminaison n'est pas CONFIRMEE reussie (pidsAfter vide). Un essai
// infructueux laisse le harnais et son Job Object ouverts, prets pour une
// nouvelle commande "terminate" — c'est ce qui rend le retry possible sans
// jamais recreer de job ni toucher un PID hors de ce job.
//
// Chaque message porte desormais un `id` de correlation (genere par Node,
// echo par le harnais) : necessaire des qu'un timeout peut laisser une
// reponse "en retard" arriver apres qu'une commande suivante a deja ete
// envoyee sur le meme flux — sans cela, une reponse tardive au PREMIER essai
// pourrait etre confondue avec la reponse au retry. Une reponse dont l'id ne
// correspond a aucune commande encore en attente est silencieusement
// ignoree (jamais traitee comme confusion de protocole).

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");
const spawn = require("cross-spawn");
const execResolver = require("./execResolver");

const IS_WINDOWS = process.platform === "win32";

const REASON_CODES = {
  ALREADY_EXITED: "PROCESS_TREE_ALREADY_EXITED",
  STOP_TIMEOUT: "PROCESS_TREE_STOP_TIMEOUT",
  UNTRACKED: "PROCESS_TREE_UNTRACKED",
  KILL_FAILED: "PROCESS_TREE_KILL_FAILED",
  PARTIAL: "PROCESS_TREE_PARTIAL",
  UNSUPPORTED_PLATFORM: "PROCESS_TREE_UNSUPPORTED_PLATFORM",
  SPAWN_FAILED: "PROCESS_TREE_SPAWN_FAILED",
  SPAWN_RECONCILING: "PROCESS_TREE_SPAWN_RECONCILING",
  NOT_STARTED: "PROCESS_TREE_NOT_STARTED",
  HARNESS_LOST: "PROCESS_TREE_HARNESS_LOST",
  INVALID_COMMAND: "PROCESS_TREE_INVALID_COMMAND",
  // SEC-P1F : lancement tardif jamais resolu dans ses bornes (harnais encore
  // vivant mais muet) — distinct de HARNESS_LOST (mort reelle du harnais).
  LAUNCH_UNRESOLVED: "PROCESS_TREE_LAUNCH_UNRESOLVED",
  // SEC-P1F : Stop recu pendant un lancement tardif — annulation demandee,
  // resultat verifie pas encore disponible (jamais un succes).
  STOP_DEFERRED: "PROCESS_TREE_STOP_DEFERRED",
};

// SEC-P1F : lancement tardif. Quand `spawned` n'arrive pas dans
// spawnTimeoutMs alors que le harnais est vivant (ex. premier demarrage sur
// une machine froide : compilations Add-Type), l'ownership passe en
// "spawn_late" (non terminal) au lieu d'etre perdue :
//   - un `spawned` tardif n'est adopte qu'apres confirmation par le harnais
//     (`status`) que ce PID est bien dans SON Job Object ;
//   - un Stop, ou l'expiration de lateSpawnDeadlineMs, fait passer en
//     "spawn_abandoning" : marqueur d'annulation PRIVE (dossier temporaire
//     propre a cette ownership, jamais expose) verifie par le harnais AVANT
//     CreateProcess, puis EOF sur SON stdin prive (le harnais termine alors
//     son propre Job Object des qu'il atteint sa boucle) ;
//   - seuls une preuve "not_started" du harnais ou une terminaison verifiee
//     (Job vide + PIDs morts cote Node) concluent avec succes ;
//   - sans conclusion dans les bornes : "launch_unresolved" (terminal pour
//     Node, ressources liberees, jamais un succes, jamais confondu avec une
//     mort du harnais).
// Aucun nouveau mecanisme de terminaison : uniquement TerminateJobObject du
// harnais proprietaire. Aucun kill par PID ou par nom.
const DEFAULT_LATE_SPAWN_DEADLINE_MS = 60000;
// Borne de confirmation apres EOF/annulation : meme valeur que le budget
// par defaut existant de stopTracked/verifyTerminated (5000 ms).
const DEFAULT_LAUNCH_CONFIRM_MS = 5000;
const LATE_SPAWN_STATES = new Set(["spawn_late", "spawn_abandoning"]);

// Etats terminaux : plus aucune commande n'est jamais envoyee au harnais.
const TERMINAL_STATES = new Set(["stopped", "ownership_lost", "launch_unresolved"]);
const SPAWN_PHASES = new Set(["not_started", "owned_suspended", "owned_running", "spawn_reconciling", "terminated_verified", "ownership_lost"]);

// SEC-P0.7 Blocker #3 : bornes de retention memoire des enregistrements
// d'ownership APRES convergence terminale SAFE (state === "stopped"
// uniquement — jamais "ownership_lost", jamais un etat ambigu, voir
// pruneSafeTombstones()). Deliberement generreuses par rapport a l'usage
// normal (un utilisateur qui revient consulter/re-arreter une execution
// recente via /api/agent/*) tout en empechant `trees` de croitre sans borne
// au fil de centaines d'executions successives (Team mode, sessions
// longues). Le TTL est mesure depuis l'INSTANT DE TOMBSTONING
// (record.tombstonedAt), jamais rafraichi par une simple lecture
// (getOwnershipState/verifyTerminated) : un tombstone consulte souvent ne
// doit pas pour autant survivre indefiniment, ce qui garderait la politique
// simple et son comportement previsible dans le temps.
const DEFAULT_SAFE_TOMBSTONE_MAX_COUNT = 200;
const DEFAULT_SAFE_TOMBSTONE_TTL_MS = 15 * 60 * 1000;
const retentionConfig = {
  maxCount: DEFAULT_SAFE_TOMBSTONE_MAX_COUNT,
  ttlMs: DEFAULT_SAFE_TOMBSTONE_TTL_MS,
};

// Script PowerShell FIXE du harnais. Ne JAMAIS construire ce texte a partir
// d'une entree variable : `command`/`args`/`cwd`/`env` ne voyagent que comme
// DONNEES JSON, jamais interpolees dans ce script. Ne JAMAIS non plus
// allonger ce texte pour y ajouter de la documentation/des commentaires
// explicatifs : chaque caractere ici est transmis via `-EncodedCommand`
// (voir getEncodedCommandSize()/le garde-fou de test/processTree.test.js —
// revue independante SEC-P0.7B, marge deja etroite sous la limite Windows
// CreateProcess). Toute note sur le fonctionnement du harnais doit vivre
// ICI, dans le fichier .js, jamais a l'interieur du gabarit ci-dessous.
//
// SEC-P0.7B-FIX1 (finding LOW #5, revue independante SEC-P0.7B) : Dispose()
// explicite sur PTTrackedProcess.Proc (classe C# ci-dessous) evalue et
// delibérement NON ajoute. Raisons : (1) un seul PTTrackedProcess/Proc
// existe pour toute la duree de vie d'UNE instance de harnais (un
// powershell.exe par ownershipId) ; des que Do-Terminate() reussit, le
// harnais ferme le Job Object puis termine lui-meme tout son processus —
// l'OS recupere alors DE TOUTE FACON tous les handles .NET du harnais,
// Dispose() explicite ou non, donc aucune fuite reelle entre deux
// executions. (2) Process.Dispose() n'attend pas la fin des threads de
// lecture asynchrones (BeginOutputReadLine/BeginErrorReadLine) : l'appeler
// pendant qu'un OutputDataReceived/ErrorDataReceived est encore en vol est
// un risque de course documente (ObjectDisposedException dans un delegate
// asynchrone, non rattrapable proprement dans ce harnais) — un crash non
// structure a ce moment ressemblerait a un nouveau cas HARNESS_LOST,
// strictement pire que l'absence de Dispose(). Le benefice (aucun) ne
// justifie ni ce risque ni l'octet supplementaire dans la charge transmise.
//
// SEC-P0.7A-FIX1 (Unicode, finding MEDIUM) : `[Console]::In`/`[Console]::Out`
// dependent de `[Console]::InputEncoding`/`OutputEncoding`, qui restent au
// codepage OEM/ANSI par defaut MEME apres avoir pose OutputEncoding = UTF8 —
// constate empiriquement peu fiable pour un processus PowerShell 5.1
// entierement redirige (pipes, non-interactif). Le fix contourne
// entierement la classe Console pour le protocole : on ouvre les flux
// stdin/stdout bruts (`OpenStandardInput`/`OpenStandardOutput`) et on les
// enveloppe explicitement dans un StreamReader/StreamWriter UTF-8 SANS BOM
// (un BOM au milieu d'un flux ligne-par-ligne continu serait invalide) —
// decodage/encodage alors garanti par construction, independant de toute
// configuration de console ambiante.
const HARNESS_SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -Namespace PT -Name Win32 -MemberDefinition @"
[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateJobObjectW(IntPtr a, string n);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateJobObject(IntPtr job, uint code);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, uint len, out uint retLen);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
"@
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public struct PT_IO_COUNTERS { public ulong R,W,O,ROP,WOP,OOP; }
[StructLayout(LayoutKind.Sequential)]
public struct PT_JOBOBJECT_BASIC_LIMIT_INFORMATION {
  public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
  public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
  public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
}
[StructLayout(LayoutKind.Sequential)]
public struct PT_JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
  public PT_JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public PT_IO_COUNTERS IoInfo;
  public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
}
"@
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
public class PTRelayWriter {
  private readonly StreamWriter writer;
  private readonly object lockObj = new object();
  public PTRelayWriter(StreamWriter w) { writer = w; }
  public void WriteLine(string json) {
    lock (lockObj) { writer.WriteLine(json); }
  }
}
public class PTLegacyTrackedProcess {
  public Process Proc;
  private PTRelayWriter relay;
  public PTLegacyTrackedProcess(PTRelayWriter r) { relay = r; }
  private static string Escape(string s) { return s; }
  public int Start(ProcessStartInfo psi) {
    psi.UseShellExecute = false;
    psi.CreateNoWindow = true;
    psi.RedirectStandardInput = true;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    psi.StandardOutputEncoding = new UTF8Encoding(false);
    psi.StandardErrorEncoding = new UTF8Encoding(false);
    Proc = new Process();
    Proc.StartInfo = psi;
    Proc.EnableRaisingEvents = true;
    Proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) {
      if (e.Data != null) relay.WriteLine("{\\"type\\":\\"stdout\\",\\"pid\\":" + Proc.Id + ",\\"data\\":\\"" + Escape(e.Data) + "\\"}");
    };
    Proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) {
      if (e.Data != null) relay.WriteLine("{\\"type\\":\\"stderr\\",\\"pid\\":" + Proc.Id + ",\\"data\\":\\"" + Escape(e.Data) + "\\"}");
    };
    Proc.Exited += delegate(object s, EventArgs e) {
      relay.WriteLine("{\\"type\\":\\"exited\\",\\"pid\\":" + Proc.Id + ",\\"code\\":" + Proc.ExitCode + "}");
    };
    throw new InvalidOperationException("legacy Process.Start path disabled; use PTTrackedProcess native launcher");
  }
}
"@
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$stdIn = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom)
$stdOut = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8NoBom)
$stdOut.AutoFlush = $true
$relay = New-Object PTRelayWriter($stdOut)

function ConvertTo-WindowsArgumentString($argList) {
  $parts = @()
  foreach ($a in $argList) {
    $s = [string]$a
    if ($s.Length -gt 0 -and $s -notmatch '[\\s"]') {
      $parts += $s
      continue
    }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $i = 0
    while ($i -lt $s.Length) {
      $numBackslashes = 0
      while ($i -lt $s.Length -and $s[$i] -eq '\\') { $numBackslashes++; $i++ }
      if ($i -eq $s.Length) {
        [void]$sb.Append('\\' * ($numBackslashes * 2))
        break
      } elseif ($s[$i] -eq '"') {
        [void]$sb.Append('\\' * ($numBackslashes * 2 + 1))
        [void]$sb.Append('"')
        $i++
      } else {
        [void]$sb.Append('\\' * $numBackslashes)
        [void]$sb.Append($s[$i])
        $i++
      }
    }
    [void]$sb.Append('"')
    $parts += $sb.ToString()
  }
  return [string]::Join(" ", $parts)
}

function Write-Msg($obj) {
  $line = ($obj | ConvertTo-Json -Compress -Depth 6)
  $relay.WriteLine($line)
}

function Get-JobPids($job) {
  $capacity = 512
  $bufLen = 8 + (8 * $capacity)
  $buf = [Runtime.InteropServices.Marshal]::AllocHGlobal($bufLen)
  try {
    [Runtime.InteropServices.Marshal]::WriteInt32($buf, 0, $capacity)
    [Runtime.InteropServices.Marshal]::WriteInt32($buf, 4, 0)
    $retLen = 0
    $ok = [PT.Win32]::QueryInformationJobObject($job, 3, $buf, [uint32]$bufLen, [ref]$retLen)
    if (-not $ok) { return [long[]]@() }
    $nInList = [Runtime.InteropServices.Marshal]::ReadInt32($buf, 4)
    $result = [long[]]::new($nInList)
    for ($i = 0; $i -lt $nInList; $i++) {
      $result[$i] = [Runtime.InteropServices.Marshal]::ReadInt64($buf, 8 + ($i * 8))
    }
    return , $result
  } finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($buf)
  }
}

$job = [PT.Win32]::CreateJobObjectW([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) {
  Write-Msg @{ type = "error"; id = $null; reasonCode = "PROCESS_TREE_JOB_CREATE_FAILED"; win32Error = [Runtime.InteropServices.Marshal]::GetLastWin32Error() }
  exit 1
}

$info = New-Object PT_JOBOBJECT_EXTENDED_LIMIT_INFORMATION
$info.BasicLimitInformation.LimitFlags = [uint32]0x00002000
$len = [Runtime.InteropServices.Marshal]::SizeOf([type][PT_JOBOBJECT_EXTENDED_LIMIT_INFORMATION])
$ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)
[Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
$setOk = [PT.Win32]::SetInformationJobObject($job, 9, $ptr, [uint32]$len)
[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
if (-not $setOk) {
  Write-Msg @{ type = "error"; id = $null; reasonCode = "PROCESS_TREE_JOB_CONFIG_FAILED"; win32Error = [Runtime.InteropServices.Marshal]::GetLastWin32Error() }
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 1
}

$requestLine = $stdIn.ReadLine()
if ($null -eq $requestLine) {
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 1
}
$request = $requestLine | ConvertFrom-Json
$requestId = $request.id
$launcherSourcePath = [string]$request.launcherSourcePath
if ([string]::IsNullOrWhiteSpace($launcherSourcePath) -or -not [IO.Path]::IsPathRooted($launcherSourcePath) -or -not [IO.File]::Exists($launcherSourcePath)) {
  Write-Msg @{ type = "error"; id = $requestId; reasonCode = "PROCESS_TREE_LAUNCHER_UNAVAILABLE" }
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 1
}
try { Add-Type -Path $launcherSourcePath -ErrorAction Stop } catch {
  Write-Msg @{ type = "error"; id = $requestId; reasonCode = "PROCESS_TREE_LAUNCHER_COMPILE_FAILED"; message = $_.Exception.Message }
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 1
}
$relay = New-Object PTNativeRelay($stdOut)

$tracked = New-Object PTTrackedProcess($relay)
try {
  $overrides = @{}
  if ($null -ne $request.env) { foreach ($prop in $request.env.PSObject.Properties) { $overrides[[string]$prop.Name] = [string]$prop.Value } }
  $hooks = $request.testHooks
  $readyPath = if ($null -ne $hooks) { [string]$hooks.preResumeReadyPath } else { $null }
  $releasePath = if ($null -ne $hooks) { [string]$hooks.preResumeReleasePath } else { $null }
  $forceAssociationFailure = $false; $forceResumeFailure = $false; $dropSpawned = $false; $delaySpawnedMs = 0; $exitBeforeSpawned = $false; $forceNotStarted = $false; $dbs = 0
  if ($null -ne $hooks) { $forceAssociationFailure=[bool]$hooks.forceAssociationFailure; $forceResumeFailure=[bool]$hooks.forceResumeFailure; $dropSpawned=[bool]$hooks.dropSpawned; $delaySpawnedMs=[int]$hooks.delaySpawnedMs; $exitBeforeSpawned=[bool]$hooks.exitBeforeSpawned; $forceNotStarted=[bool]$hooks.forceNotStarted; $dbs=[int]$hooks.delayBeforeSpawnMs }
  if ($dbs -gt 0) { Start-Sleep -Milliseconds $dbs }
  if ($request.cancelPath -and [IO.File]::Exists([string]$request.cancelPath)) { $forceNotStarted = $true }
  if ($forceNotStarted) { throw [InvalidOperationException]::new("injected pre-CreateProcess failure") }
  [void]$tracked.Start($job, [string]$request.command, @($request.args), [string]$request.cwd, $overrides, $readyPath, $releasePath, $forceAssociationFailure, $forceResumeFailure, [string]$request.stdinFilePath)
} catch {
  $failureStage = if ($forceNotStarted) { "not_started" } else { $tracked.StartStage }
  Write-Msg @{ type = "error"; id = $requestId; reasonCode = "PROCESS_TREE_SPAWN_FAILED"; stage = $failureStage; message = $_.Exception.Message; command = $request.command; cwd = $request.cwd }
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 1
}
if ($exitBeforeSpawned) {
  [PT.Win32]::CloseHandle($job) | Out-Null
  exit 0
}
if ($delaySpawnedMs -gt 0) { Start-Sleep -Milliseconds $delaySpawnedMs }
if (-not $dropSpawned) { Write-Msg @{ type = "spawned"; id = $requestId; ok = $true; pid = $tracked.Pid } }
$tracked.PublishSpawned()

function Do-Terminate($id) {
  $pidsBefore = Get-JobPids $job
  $termOk = [PT.Win32]::TerminateJobObject($job, 1)
  $termErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  $deadline = (Get-Date).AddMilliseconds(3000)
  $pidsAfter = Get-JobPids $job
  while ($pidsAfter.Count -gt 0 -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 50
    $pidsAfter = Get-JobPids $job
  }
  $success = $termOk -and $pidsAfter.Count -eq 0
  Write-Msg @{ type = "terminated"; id = $id; ok = $success; win32Error = $termErr; pidsBefore = @($pidsBefore); pidsAfter = @($pidsAfter) }
  return $success
}

while ($true) {
  $line = $stdIn.ReadLine()
  if ($null -eq $line) {
    Do-Terminate($null) | Out-Null
    [PT.Win32]::CloseHandle($job) | Out-Null
    break
  }
  $cmd = $null
  try { $cmd = $line | ConvertFrom-Json } catch { continue }
  if ($cmd.cmd -eq "status") {
    Write-Msg @{ type = "status"; id = $cmd.id; pids = @(Get-JobPids $job) }
  } elseif ($cmd.cmd -eq "terminate") {
    $success = Do-Terminate($cmd.id)
    if ($success) {
      [PT.Win32]::CloseHandle($job) | Out-Null
      break
    }
  }
}
`;

let cachedPowerShellPath;
function resolvePowerShell() {
  if (cachedPowerShellPath !== undefined) return cachedPowerShellPath;
  cachedPowerShellPath = execResolver.resolveTrustedExecutable("powershell");
  return cachedPowerShellPath;
}

// ownershipId -> record. Un record reste present apres un arret terminal
// (idempotence de stopTracked/verifyTerminated) jusqu'a un appel explicite
// a forgetOwnership() — jamais supprime automatiquement.
const trees = new Map();

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePidList(value) {
  const flat = Array.isArray(value) ? value.flat(Infinity) : [];
  return flat.map((pid) => Number(pid)).filter((pid) => Number.isFinite(pid) && pid > 0);
}

// Borne memoire pour le contexte de diagnostic stderr du harnais (SEC-P0.7A
// FIX1, finding LOW #4). Le harnais n'ecrit jamais intentionnellement de
// donnee de commande/environnement sur son propre stderr (seul le
// diagnostic PowerShell/.NET non sollicite peut y atterrir) ; on ne conserve
// qu'une fenetre bornee, jamais l'integralite, pour eviter toute croissance
// memoire non bornee ET pour limiter l'exposition si un message .NET venait
// a echo une partie d'un chemin/argument.
const STDERR_TAIL_MAX_CHARS = 4096;

// Attache un drain TOUJOURS actif sur le stderr du harnais : le simple fait
// de mettre le flux en mode "flowing" (listener 'data') garantit par
// construction (Node.js) qu'aucune pression de buffer OS ne peut jamais
// bloquer l'ecriture du harnais sur son propre stderr, quel que soit le
// volume — condition necessaire et suffisante, indépendante de la taille
// exacte du tampon systeme. Voir test/processTree.test.js pour une
// demonstration isolee du risque que ceci elimine.
function attachStderrDrain(record) {
  record.stderrTail = "";
  const stream = record.harnessProcess.stderr;
  if (!stream) return;
  stream.on("data", (chunk) => {
    record.stderrTail += chunk.toString("utf8");
    if (record.stderrTail.length > STDERR_TAIL_MAX_CHARS) {
      record.stderrTail = record.stderrTail.slice(-STDERR_TAIL_MAX_CHARS);
    }
  });
  stream.on("error", () => {
    /* le stream disparait avec le processus ; rien a faire de plus */
  });
}

// Envoie un objet JSON (une ligne) au harnais et attend la reponse portant
// le MEME `id` de correlation. Une reponse dont l'id ne correspond a aucune
// entree en attente est ignoree silencieusement (voir la note de
// correlation en tete de fichier — necessaire pour un retry sur en-tete
// timeout sans confondre une reponse tardive au premier essai avec la
// reponse au second).
function sendCommandRaw(record, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    // Course possible (constatee et corrigee pendant SEC-P0.7A-FIX1) :
    // une confirmation de succes tardive et non appariee (voir
    // `rl.on("line")`) peut faire passer l'ownership en etat terminal ET
    // liberer record.harnessProcess (closeHarness) de facon totalement
    // asynchrone, y compris PENDANT qu'un appel a doStop() en cours est
    // suspendu entre deux `await`. Sans ce garde, la tentative d'ecriture
    // suivante plantait sur `record.harnessProcess.stdin` (devenu null).
    // Ici, on detecte ce cas AVANT toute tentative d'ecriture et on le
    // signale distinctement (`alreadyTerminal`) pour que l'appelant
    // renvoie simplement le resultat (reussi) deja mis en cache, plutot
    // que de le confondre avec un veritable timeout ou une veritable perte
    // du harnais.
    if (TERMINAL_STATES.has(record.state)) {
      const err = new Error("processTree: l'ownership est deja dans un etat terminal.");
      err.alreadyTerminal = true;
      reject(err);
      return;
    }
    if (record.harnessExited || !record.harnessProcess) {
      const err = new Error("processTree: le harnais est deja arrete.");
      err.reasonCode = REASON_CODES.HARNESS_LOST;
      reject(err);
      return;
    }
    const id = String(record.nextRequestId++);
    let settled = false;
    const entry = {
      resolve: (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        record.pendingResolvers.delete(id);
        resolve(msg);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        record.pendingResolvers.delete(id);
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      // IMPORTANT (SEC-P0.7A-FIX1) : ce timeout ne signifie PAS que le
      // harnais/job est mort. On abandonne l'ATTENTE de cette reponse
      // precise (elle pourra arriver plus tard et sera alors simplement
      // ignoree faute d'entree correspondante), mais on NE TOUCHE JAMAIS au
      // harnais ici — jamais de kill, jamais de fermeture de flux. La seule
      // preuve acceptee d'une perte reelle de capacite est l'evenement
      // `exit` du processus harnais lui-meme (voir plus bas).
      const err = new Error("processTree: le harnais n'a pas repondu dans le delai imparti.");
      err.reasonCode = REASON_CODES.STOP_TIMEOUT;
      entry.reject(err);
    }, timeoutMs);

    record.pendingResolvers.set(id, entry);
    try {
      record.harnessProcess.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, "utf8");
    } catch (err) {
      entry.reject(err);
    }
  });
}

// Detruit explicitement les flux stdio du harnais. N'est appele que lorsque
// le harnais est REELLEMENT en train de disparaitre (processus deja sorti,
// ou volontairement abandonne apres un succes confirme) — jamais en reaction
// a un simple timeout de reponse (voir sendCommandRaw ci-dessus).
function destroyHarnessStreams(harnessProcess) {
  if (!harnessProcess) return;
  for (const stream of [harnessProcess.stdin, harnessProcess.stdout, harnessProcess.stderr]) {
    try {
      if (stream && !stream.destroyed) stream.destroy();
    } catch {
      /* deja detruit */
    }
  }
}

function closeHarness(record) {
  try {
    record.rl.close();
  } catch {
    /* deja ferme */
  }
  destroyHarnessStreams(record.harnessProcess);
  record.harnessProcess = null;
}

// Debloque IMMEDIATEMENT toute commande encore en attente de reponse au
// moment ou l'ownership vient de converger vers un etat terminal (voir
// applyConfirmedTermination) — jamais laisser un appelant (stopTracked,
// reconcileSpawn, verifyTerminated via une commande "status" concurrente)
// attendre passivement l'expiration de son propre timeout alors que la
// verite est deja connue (SEC-P0.7 Blocker #3, item 10 : "no timeout may
// remain alive unnecessarily"). `alreadyTerminal` reutilise exactement le
// meme contrat que sendCommandRaw() pose deja pour un ownership DEJA
// terminal au moment de l'appel — les deux chemins convergent donc vers la
// meme gestion cote appelant (retourner record.stopResult mis en cache),
// jamais une erreur nouvelle a interpreter.
function rejectStalePending(record) {
  if (record.pendingResolvers.size === 0) return;
  const err = new Error("processTree: l'ownership vient de converger vers un etat terminal ; commande abandonnee.");
  err.alreadyTerminal = true;
  for (const resolver of record.pendingResolvers.values()) resolver.reject(err);
  record.pendingResolvers.clear();
}

// Liberation explicite et IDEMPOTENTE des references "lourdes" d'un
// enregistrement (SEC-P0.7 Blocker #3). N'est appelee qu'une fois la
// convergence terminale SAFE prouvee (applyConfirmedTermination) OU la mort
// reelle du harnais confirmee (evenement `exit`, y compris pour
// "ownership_lost" — voir le commentaire dans ce dernier cas ci-dessous).
// Ne touche JAMAIS : ownershipId, state, spawnPhase, stopResult, knownPids,
// rootPid, harnessExitInfo, tombstonedAt — c'est-a-dire tout ce dont
// stopTracked/verifyTerminated/getOwnershipState ont encore besoin pour
// rester corrects sur un tombstone. Idempotent par construction
// (`record.heavyReleased`) : appelable plusieurs fois sans effet, jamais un
// point de defaillance si heavy-cleanup et tombstoning/ownership_lost se
// recoupent dans le temps.
function releaseHeavyResources(record) {
  if (record.heavyReleased) return;
  record.heavyReleased = true;
  // Callbacks optionnels fournis par l'appelant (server.js:runOnce) : leurs
  // closures peuvent retenir arbitrairement plus que ce module (buffers de
  // sortie, sockets, reponses HTTP) — plus aucune donnee ne peut de toute
  // facon leur etre relayee une fois le tombstone pose (rl ferme ci-dessous).
  record.onStdout = null;
  record.onStderr = null;
  record.onExit = null;
  try {
    if (record.rl) record.rl.close();
  } catch {
    /* deja ferme */
  }
  record.rl = null;
  destroyHarnessStreams(record.harnessProcess);
  record.harnessProcess = null;
  record.stderrTail = "";
  record.spawnReconcilePromise = null;
  // Une chaine de promesses deja resolue est de toute facon eligible au GC
  // des qu'elle n'est plus referencee ; on la reinitialise ici seulement par
  // clarte d'intention (aucune commande future ne sera plus jamais envoyee
  // pour cette ownership).
  record.commandChain = Promise.resolve();
}

// SEC-P0.7 Blocker #3 : eviction paresseuse et bornee des tombstones SAFE
// uniquement (state === "stopped"). Jamais un timer/intervalle global —
// declenchee UNIQUEMENT depuis applyConfirmedTermination, c'est-a-dire au
// moment precis ou un NOUVEAU tombstone SAFE apparait (une operation deja
// deterministe et existante). Ne touche jamais "ownership_lost" ni aucun
// etat ambigu/non-terminal (stop_unconfirmed, spawn_reconciling, running,
// starting, stopping) : le fail-closed de Blocker #2 reste ainsi permanent,
// jamais soumis a une politique memoire.
function pruneSafeTombstones(now = Date.now()) {
  let candidates = null;
  for (const record of trees.values()) {
    if (record.state !== "stopped" || typeof record.tombstonedAt !== "number") continue;
    if (now - record.tombstonedAt > retentionConfig.ttlMs) {
      trees.delete(record.ownershipId);
      continue;
    }
    (candidates || (candidates = [])).push(record);
  }
  if (!candidates || candidates.length <= retentionConfig.maxCount) return;
  candidates.sort((a, b) => a.tombstonedAt - b.tombstonedAt);
  const excess = candidates.length - retentionConfig.maxCount;
  for (let i = 0; i < excess; i++) trees.delete(candidates[i].ownershipId);
}

function adoptSpawnedRecord(record, msg) {
  if (!record || !msg || !msg.ok || !Number.isFinite(Number(msg.pid))) return false;
  if (record.spawnPhase === "terminated_verified" || TERMINAL_STATES.has(record.state)) return false;
  if (record.rootPid !== null && record.rootPid !== Number(msg.pid)) return false;
  record.rootPid = Number(msg.pid);
  record.knownPids = record.knownPids.length ? record.knownPids : [record.rootPid];
  record.spawnPhase = "owned_running";
  if (record.state === "starting" || record.state === "spawn_reconciling") record.state = "running";
  return true;
}

// spawnTracked(command, args, options) -> { ownershipId, rootPid, startedAt }
//
// `command` DOIT etre un chemin absolu deja resolu (voir
// execResolver.resolveTrustedExecutable) — ce module ne fait aucune
// resolution de nom lui-meme, exactement comme le reste du projet ne spawn
// jamais un nom nu sur un cwd potentiellement hostile (SEC-P0.1).
async function spawnTracked(command, args = [], options = {}) {
  if (!IS_WINDOWS) {
    const err = new Error(
      "processTree.spawnTracked: seule la plateforme Windows est prise en charge a ce stade (SEC-P0.7A)."
    );
    err.reasonCode = REASON_CODES.UNSUPPORTED_PLATFORM;
    err.provenNotStarted = true;
    throw err;
  }
  if (typeof command !== "string" || !path.win32.isAbsolute(command)) {
    const err = new Error(
      "processTree.spawnTracked: `command` doit etre un chemin absolu deja resolu — jamais un nom nu."
    );
    err.reasonCode = REASON_CODES.INVALID_COMMAND;
    err.provenNotStarted = true;
    throw err;
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new TypeError("processTree.spawnTracked: `args` doit etre un tableau de chaines.");
  }
  // SEC-P0.7 CRITICAL FIX : transport optionnel du stdin du processus
  // trackee via un FICHIER (jamais un pipe alimente par ce module, jamais
  // une commande shell type/cat/Get-Content) — voir windowsJobLauncher.cs.
  // Sert a livrer un contenu potentiellement dangereux (ex. le prompt Codex,
  // voir server.js) SANS jamais le faire transiter par argv/la ligne de
  // commande d'un lanceur .cmd/.bat. Meme exigence de chemin absolu que
  // `command` — jamais une resolution relative au cwd de la cible.
  if (options.stdinFilePath !== undefined && options.stdinFilePath !== null) {
    if (typeof options.stdinFilePath !== "string" || !path.win32.isAbsolute(options.stdinFilePath)) {
      const err = new Error(
        "processTree.spawnTracked: `stdinFilePath`, si fourni, doit etre un chemin absolu deja resolu."
      );
      err.reasonCode = REASON_CODES.INVALID_COMMAND;
      err.provenNotStarted = true;
      throw err;
    }
  }

  const powershellPath = resolvePowerShell();
  if (!powershellPath) {
    const err = new Error("processTree.spawnTracked: impossible de resoudre powershell.exe via PATH.");
    err.reasonCode = REASON_CODES.SPAWN_FAILED;
    err.provenNotStarted = true;
    throw err;
  }

  // SEC-P1F : bornes du lancement tardif (options internes : jamais relayees
  // par executionOwnership/runOnce, qui ne transmettent qu'une liste fermee
  // d'options) et marqueur d'annulation PRIVE a cette ownership. Le dossier
  // est cree par Node (mkdtemp, nom aleatoire, profil utilisateur) ; son
  // chemin ne sort jamais de ce module (ni getOwnershipState, ni resultats).
  const lateSpawnDeadlineMs =
    Number.isFinite(options.lateSpawnDeadlineMs) && options.lateSpawnDeadlineMs > 0 ? options.lateSpawnDeadlineMs : DEFAULT_LATE_SPAWN_DEADLINE_MS;
  const launchConfirmMs =
    Number.isFinite(options.launchConfirmMs) && options.launchConfirmMs > 0 ? options.launchConfirmMs : DEFAULT_LAUNCH_CONFIRM_MS;
  const cancelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ad-pt-launch-"));
  const cancelPath = path.join(cancelDir, "cancel");

  const encoded = Buffer.from(HARNESS_SCRIPT, "utf16le").toString("base64");
  const harnessProcess = spawn(
    powershellPath,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );

  const ownershipId = crypto.randomUUID();
  const record = {
    ownershipId,
    rootPid: null,
    harnessProcess,
    harnessPid: harnessProcess.pid,
    startedAt: Date.now(),
    state: "starting",
    spawnPhase: "spawn_reconciling",
    spawnRequestId: null,
    spawnReconcilePromise: null,
    knownPids: [],
    stopResult: null,
    commandChain: Promise.resolve(),
    pendingResolvers: new Map(),
    nextRequestId: 1,
    harnessExited: false,
    harnessExitInfo: null,
    stderrTail: "",
    // SEC-P0.7 Blocker #3 : voir releaseHeavyResources()/pruneSafeTombstones().
    heavyReleased: false,
    tombstonedAt: null,
    // SEC-P0.7B : relais optionnel de la sortie du processus trackee vers
    // l'appelant (server.js:runOnce en a besoin pour preserver le
    // comportement stdout/stderr/exit-code existant). Purement informatif —
    // ne participe JAMAIS a la machine a etats de l'ownership (voir plus
    // bas) : un processus qui sort naturellement ne rend pas a lui seul
    // l'ownership terminale, exactement comme SEC-P0.7A l'a etabli pour un
    // parent qui sort en laissant des descendants vivants.
    onStdout: typeof options.onStdout === "function" ? options.onStdout : null,
    onStderr: typeof options.onStderr === "function" ? options.onStderr : null,
    onExit: typeof options.onExit === "function" ? options.onExit : null,
    rl: readline.createInterface({ input: harnessProcess.stdout }),
    // SEC-P1F : etat du lancement tardif (voir enterSpawnLate/abandonLaunch).
    launch: {
      cancelDir,
      cancelPath,
      lateSpawnDeadlineMs,
      launchConfirmMs,
      deadlineAt: null,
      deadlineTimer: null,
      unresolvedTimer: null,
      cancelRequested: false,
      eofSent: false,
      lateSpawnedPid: null,
      waiters: [],
    },
  };
  trees.set(ownershipId, record);
  attachStderrDrain(record);

  // SEC-P1F : le traitement d'une ligne est une fonction nommee du record,
  // pour que les tests puissent soumettre des messages forges au VRAI
  // traitement (__injectHarnessLineForTests) ; en production, seul le flux
  // stdout prive du harnais proprietaire l'alimente.
  record.handleLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    // Messages de relais non sollicites (sans id de correlation, jamais une
    // reponse a une commande) : dispatch vers les callbacks optionnels de
    // l'appelant, jamais traites comme une reponse de protocole ni comme un
    // signal de terminaison. `pid` est celui du processus RACINE trackee
    // (le seul dont ce module relaie la sortie, exactement comme
    // cross-spawn ne donnait deja acces qu'a la sortie du processus lance
    // directement, jamais celle d'un sous-processus).
    if (msg && msg.type === "stdout") {
      if (record.onStdout) record.onStdout(msg.data);
      return;
    }
    if (msg && msg.type === "stderr") {
      if (record.onStderr) record.onStderr(msg.data);
      return;
    }
    if (msg && msg.type === "exited") {
      if (record.onExit) record.onExit(msg.code);
      return;
    }
    const key = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : null;
    if (key === null) {
      // SEC-P1F : seul `terminated` sans id (boucle du harnais apres EOF)
      // est examine, sous conditions strictes (voir handleEofTerminated).
      if (msg && msg.type === "terminated") handleEofTerminated(record, msg);
      return;
    }
    const resolver = record.pendingResolvers.get(key);
    if (resolver) {
      resolver.resolve(msg);
      return;
    }
    if (msg && msg.type === "spawned" && record.spawnRequestId !== null && String(msg.id) === String(record.spawnRequestId)) {
      if (LATE_SPAWN_STATES.has(record.state)) handleLateSpawned(record, msg);
      else adoptSpawnedRecord(record, msg);
      return;
    }
    // SEC-P1F : erreur tardive de LA requete de lancement de ce harnais.
    if (msg && msg.type === "error" && record.spawnRequestId !== null && String(msg.id) === String(record.spawnRequestId) && LATE_SPAWN_STATES.has(record.state)) {
      handleLateSpawnError(record, msg);
      return;
    }
    // Reponse sans correspondance (retard apres un timeout de reponse deja
    // abandonne cote Node -- voir sendCommandRaw). Ce n'est PAS ignore sans
    // condition : un burst d'appels stopTracked() rapproches (chacun avec un
    // timeout trop court) peut legitimement faire reussir une terminaison
    // "en arriere-plan" du point de vue de Node (le harnais avait deja
    // confirme le succes et clot lui-meme son job avant que Node n'ait pu
    // faire correspondre la reponse a un appel encore en attente) -- sans
    // ceci, ce succes reel serait perdu et l'ownership finirait a tort en
    // "ownership_lost" au lieu de "stopped" quand le harnais se ferme juste
    // apres (voir le test "repeated timeout"). Une confirmation de succes
    // non appariee reste donc appliquee comme verite terrain ; tout le
    // reste (statut, ou un echec non apparie) est ignore sans effet — cette
    // donnee provient necessairement de NOTRE PROPRE harnais repondant a
    // une commande que NOUS avons emise, jamais d'une source externe.
    if (msg && msg.type === "terminated" && msg.ok === true && !TERMINAL_STATES.has(record.state)) {
      applyConfirmedTermination(record, msg);
    }
  };
  record.rl.on("line", record.handleLine);

  // `close` s'est revele NE PAS toujours se declencher de facon fiable pour
  // ce processus (constate empiriquement : jamais recu apres un SIGKILL
  // externe du harnais pendant le developpement de SEC-P0.7A-FIX1, alors
  // que `exit` se declenche toujours). On s'appuie donc uniquement sur
  // `exit`, seul evenement garanti.
  //
  // `exit` peut neanmoins se declencher AVANT que tout le stdout deja ecrit
  // par le harnais (ex. un dernier message "terminated" confirmant un
  // succes) ait fini d'etre lu cote Node. On debloque donc IMMEDIATEMENT
  // tout appel encore en attente d'une reponse (jamais laisser un appelant
  // pendre indefiniment), mais on DEFERE d'un tick (`setImmediate`) la
  // decision finale de l'etat de l'ownership et le nettoyage des flux : ceci
  // laisse le temps a un evenement `line` deja en file (qui aurait pu, via
  // applyConfirmedTermination, deja enregistrer un succes reel) de
  // s'executer avant qu'on ne fige a tort "ownership_lost" — sans cela, un
  // succes reel mais tardif (burst de stopTracked() rapproches, voir test
  // "repeated timeout") pouvait occasionnellement etre efface par une
  // decision prise une fraction de tick trop tot.
  harnessProcess.on("exit", (code, signal) => {
    record.harnessExited = true;
    record.harnessExitInfo = { code, signal };
    for (const resolver of record.pendingResolvers.values()) {
      const err = new Error("processTree: le harnais s'est arrete avant de repondre.");
      err.reasonCode = REASON_CODES.HARNESS_LOST;
      resolver.reject(err);
    }
    record.pendingResolvers.clear();

    // SEC-P1F : pendant un lancement tardif, la sortie du harnais peut
    // suivre de peu un message decisif (not_started, terminated apres EOF)
    // encore dans le flux stdout : on attend la fermeture des flux (`close`),
    // bornee par launchConfirmMs, avant de conclure a une perte reelle.
    const decide = () => {
      if (!TERMINAL_STATES.has(record.state)) {
        record.state = "ownership_lost";
        record.spawnPhase = "ownership_lost";
        record.stopResult = buildOwnershipLostResult(record);
      }
      if (record.launch) finishLaunch(record);
      // SEC-P0.7 Blocker #3 : la mort REELLE du harnais (seule preuve
      // acceptee, voir l'en-tete du fichier) rend ses references de flux/
      // callback provablement inutiles, meme pour "ownership_lost" — le
      // barrage fail-closed lui-meme (state/stopResult/ownershipId, deja
      // figes ci-dessus) n'est jamais touche par ce nettoyage. Idempotent :
      // si applyConfirmedTermination avait deja converge en "stopped" une
      // fraction de tick plus tot (voir le commentaire sur `exit` plus haut),
      // releaseHeavyResources() est alors deja un no-op.
      releaseHeavyResources(record);
    };
    if (LATE_SPAWN_STATES.has(record.state)) {
      let decided = false;
      const once = () => {
        if (decided) return;
        decided = true;
        clearTimeout(fallback);
        setImmediate(decide);
      };
      const fallback = setTimeout(once, record.launch.launchConfirmMs);
      if (fallback.unref) fallback.unref();
      harnessProcess.once("close", once);
    } else {
      setImmediate(decide);
    }
  });

  harnessProcess.stdin.on("error", () => {
    /* gere via l'evenement exit ci-dessus */
  });

  const spawnRequest = {
    command,
    args,
    cwd: typeof options.cwd === "string" ? options.cwd : null,
    env: options.env && typeof options.env === "object" ? options.env : null,
    launcherSourcePath: path.join(__dirname, "windowsJobLauncher.cs"),
    testHooks: options.__testHooks && typeof options.__testHooks === "object" ? options.__testHooks : null,
    stdinFilePath: typeof options.stdinFilePath === "string" ? options.stdinFilePath : null,
    cancelPath,
  };

  let spawnResponse;
  record.spawnRequestId = record.nextRequestId;
  try {
    spawnResponse = await sendCommandRaw(record, spawnRequest, options.spawnTimeoutMs || 10000);
  } catch (err) {
    return lateSpawnResult(record, err && err.reasonCode);
  }

  if (spawnResponse && spawnResponse.stage === "not_started") {
    record.spawnPhase = "not_started";
    record.state = "stopped";
    trees.delete(ownershipId);
    removeLaunchArtifacts(record);
    const err = new Error("processTree.spawnTracked: bootstrap prouve sans creation de root");
    err.reasonCode = REASON_CODES.NOT_STARTED;
    err.provenNotStarted = true;
    err.details = { command, args, cwd: options.cwd };
    throw err;
  }

  if (spawnResponse && spawnResponse.stage === "terminated_verified") {
    record.spawnPhase = "terminated_verified";
    record.state = "stopped";
    trees.delete(ownershipId);
    removeLaunchArtifacts(record);
    const err = new Error("processTree.spawnTracked: bootstrap termine avant publication de spawned");
    err.reasonCode = REASON_CODES.ALREADY_EXITED;
    err.provenTerminated = true;
    err.details = { command, args, cwd: options.cwd };
    throw err;
  }

  if (!spawnResponse || spawnResponse.type !== "spawned" || !spawnResponse.ok) {
    return lateSpawnResult(record, (spawnResponse && spawnResponse.reasonCode) || REASON_CODES.SPAWN_RECONCILING);
  }

  adoptSpawnedRecord(record, spawnResponse);
  record.state = "running";
  // Le harnais a franchi la porte d'annulation (CreateProcess deja fait) :
  // le marqueur prive n'a plus aucun role.
  removeLaunchArtifacts(record);

  return { ownershipId, rootPid: record.rootPid, startedAt: record.startedAt, spawnState: "owned_running" };
}

// SEC-P1F : resultat de spawnTracked quand `spawned` n'est pas arrive dans
// spawnTimeoutMs. Contrat PUBLIC inchange (`spawnState: "spawn_reconciling"`,
// attendu par executionOwnership) ; l'etat interne explicite est expose en
// plus via `launchState`. Un harnais deja sorti reste une perte reelle.
function lateSpawnResult(record, reasonCode) {
  if (record.harnessExited || TERMINAL_STATES.has(record.state)) {
    if (!TERMINAL_STATES.has(record.state)) {
      record.state = "ownership_lost";
      record.spawnPhase = "ownership_lost";
      record.stopResult = buildOwnershipLostResult(record);
    }
  } else {
    enterSpawnLate(record);
  }
  return {
    ownershipId: record.ownershipId,
    rootPid: record.rootPid,
    startedAt: record.startedAt,
    spawnState: record.state === "ownership_lost" ? "ownership_lost" : "spawn_reconciling",
    launchState: record.state,
    reasonCode: reasonCode || REASON_CODES.SPAWN_RECONCILING,
  };
}

function enterSpawnLate(record) {
  if (TERMINAL_STATES.has(record.state) || LATE_SPAWN_STATES.has(record.state)) return;
  const launch = record.launch;
  record.state = "spawn_late";
  record.spawnPhase = "spawn_late";
  launch.deadlineAt = Date.now() + launch.lateSpawnDeadlineMs;
  launch.deadlineTimer = setTimeout(() => abandonLaunch(record), launch.lateSpawnDeadlineMs);
  if (launch.deadlineTimer.unref) launch.deadlineTimer.unref();
}

// Demande d'abandon (Stop pendant le lancement OU deadline expiree) :
// 1. marqueur d'annulation prive, verifie par le harnais AVANT CreateProcess ;
// 2. EOF sur le stdin PRIVE du harnais proprietaire : s'il a deja lance le
//    processus, sa boucle termine alors SON PROPRE Job Object (Do-Terminate).
// Jamais un succes en soi : seule une preuve ulterieure conclut.
function abandonLaunch(record) {
  if (!LATE_SPAWN_STATES.has(record.state)) return;
  const launch = record.launch;
  record.state = "spawn_abandoning";
  record.spawnPhase = "spawn_abandoning";
  if (!launch.cancelRequested) {
    launch.cancelRequested = true;
    try {
      fs.writeFileSync(launch.cancelPath, "cancel", { flag: "wx" });
    } catch {
      /* deja present : meme intention */
    }
  }
  if (!launch.eofSent && record.harnessProcess && !record.harnessExited) {
    launch.eofSent = true;
    try {
      record.harnessProcess.stdin.end();
    } catch {
      /* flux deja ferme : l'evenement exit du harnais tranchera */
    }
  }
  if (!launch.unresolvedTimer) {
    const at = Math.max(launch.deadlineAt || Date.now(), Date.now()) + launch.launchConfirmMs;
    launch.unresolvedTimer = setTimeout(() => markLaunchUnresolved(record), Math.max(1, at - Date.now()));
    if (launch.unresolvedTimer.unref) launch.unresolvedTimer.unref();
  }
}

// Bornes epuisees sans preuve : terminal pour Node (aucune attente infinie),
// jamais un succes, jamais confondu avec HARNESS_LOST. Les ressources Node
// sont liberees (le harnais ne retient plus le processus Node) ; le
// marqueur d'annulation est CONSERVE tant que le harnais vit (il peut encore
// atteindre la porte) et retire a sa sortie (voir l'evenement exit).
function markLaunchUnresolved(record) {
  if (!LATE_SPAWN_STATES.has(record.state)) return;
  record.state = "launch_unresolved";
  record.spawnPhase = "launch_unresolved";
  record.stopResult = {
    ok: false,
    reasonCode: REASON_CODES.LAUNCH_UNRESOLVED,
    ownershipId: record.ownershipId,
    message:
      "Lancement tardif non resolu dans ses bornes : aucune preuve de non-demarrage ni de terminaison verifiee. Jamais un succes ; aucune terminaison par PID/nom.",
  };
  clearLaunchTimers(record);
  try {
    if (record.harnessProcess && typeof record.harnessProcess.unref === "function") record.harnessProcess.unref();
  } catch {
    /* ignore */
  }
  rejectStalePending(record);
  releaseHeavyResources(record);
  settleLaunchWaiters(record);
}

function clearLaunchTimers(record) {
  const launch = record.launch;
  if (!launch) return;
  if (launch.deadlineTimer) clearTimeout(launch.deadlineTimer);
  if (launch.unresolvedTimer) clearTimeout(launch.unresolvedTimer);
  launch.deadlineTimer = null;
  launch.unresolvedTimer = null;
}

function settleLaunchWaiters(record) {
  const launch = record.launch;
  if (!launch || !launch.waiters.length) return;
  const waiters = launch.waiters;
  launch.waiters = [];
  for (const w of waiters) w();
}

// Attend (au plus timeoutMs) que le lancement tardif quitte spawn_late /
// spawn_abandoning. Jamais une attente infinie.
function waitForLaunchSettled(record, timeoutMs) {
  if (!LATE_SPAWN_STATES.has(record.state)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    record.launch.waiters.push(finish);
  });
}

function removeLaunchArtifacts(record) {
  const launch = record.launch;
  if (!launch || !launch.cancelDir) return;
  try {
    fs.rmSync(launch.cancelDir, { recursive: true, force: true });
  } catch {
    /* best effort : dossier temporaire prive */
  }
  launch.cancelDir = null;
}

// Fin d'un lancement tardif sur une issue PROUVEE (adoption verifiee,
// non-demarrage prouve, terminaison verifiee) ou une perte reelle.
function finishLaunch(record) {
  clearLaunchTimers(record);
  removeLaunchArtifacts(record);
  settleLaunchWaiters(record);
}

// `spawned` tardif (reponse a la requete de lancement arrivee apres
// spawnTimeoutMs) : jamais adopte sur la seule foi du message. Le harnais
// proprietaire doit confirmer par `status` que ce PID est dans SON Job
// Object. Pendant un abandon, le PID n'est retenu que pour la verification
// de la terminaison (jamais pour declarer l'execution en cours).
function handleLateSpawned(record, msg) {
  if (!msg || msg.ok !== true || !Number.isFinite(Number(msg.pid)) || Number(msg.pid) <= 0) return;
  const pid = Number(msg.pid);
  record.launch.lateSpawnedPid = pid;
  if (record.state === "spawn_abandoning") {
    if (!record.knownPids.includes(pid)) record.knownPids = [...record.knownPids, pid];
    return;
  }
  sendCommandRaw(record, { cmd: "status" }, record.launch.launchConfirmMs)
    .then((status) => {
      if (record.state !== "spawn_late") return;
      const pids = normalizePidList(status && status.pids);
      if (status && status.type === "status" && pids.includes(pid)) {
        record.rootPid = pid;
        record.knownPids = pids;
        record.spawnPhase = "owned_running";
        record.state = "running";
        finishLaunch(record);
      } else if (status && status.type === "status" && pids.length === 0) {
        applyConfirmedTermination(record, { pidsBefore: [], pidsAfter: [] });
      }
      // PID absent d'un Job non vide : anomalie, jamais une adoption ; la
      // deadline tranchera (annulation + EOF).
    })
    .catch(() => {
      /* pas de reponse : la deadline tranchera */
    });
}

// Erreur tardive de la requete de lancement (`stage` calcule par le
// harnais) : "not_started" = CreateProcess jamais appele (ex. porte
// d'annulation) ; "terminated_verified" = racine deja terminee par le
// lanceur. Toute autre etape reste a trancher par la sortie du harnais.
function handleLateSpawnError(record, msg) {
  if (msg && msg.stage === "not_started") {
    record.spawnPhase = "not_started";
    record.state = "stopped";
    record.knownPids = [];
    record.stopResult = { ok: true, reasonCode: REASON_CODES.NOT_STARTED, ownershipId: record.ownershipId, pidsBefore: [], pidsAfter: [] };
    record.tombstonedAt = Date.now();
    rejectStalePending(record);
    finishLaunch(record);
    return;
  }
  if (msg && msg.stage === "terminated_verified") {
    applyConfirmedTermination(record, { pidsBefore: [], pidsAfter: [] });
  }
}

// `terminated` sans id : emis UNIQUEMENT par la boucle du harnais apres EOF.
// Accepte seulement si TOUT est etabli : message lu sur le flux prive de CE
// harnais (correlation par construction), EOF envoye par Node pour CETTE
// ownership, etat de lancement tardif, ok, Job vide (pidsAfter), et chaque
// PID annonce (pidsBefore + PID tardif) verifie mort cote Node. Sinon
// ignore (un PID reutilise encore vivant => jamais confirme).
function handleEofTerminated(record, msg) {
  if (!record.launch || !record.launch.eofSent || !LATE_SPAWN_STATES.has(record.state)) return;
  if (!msg || msg.ok !== true || !Array.isArray(msg.pidsAfter) || !Array.isArray(msg.pidsBefore)) return;
  const pidsAfter = normalizePidList(msg.pidsAfter);
  if (pidsAfter.length !== 0) return;
  const pidsBefore = normalizePidList(msg.pidsBefore);
  const toCheck = [...new Set([...pidsBefore, ...(record.launch.lateSpawnedPid ? [record.launch.lateSpawnedPid] : [])])];
  if (toCheck.some(isPidAlive)) return;
  applyConfirmedTermination(record, { pidsBefore: toCheck, pidsAfter });
}

async function reconcileSpawn(ownershipId, options = {}) {
  const record = trees.get(ownershipId);
  if (!record) return { ok: false, reasonCode: REASON_CODES.UNTRACKED, ownershipId };
  if (record.spawnReconcilePromise) return record.spawnReconcilePromise;
  if (record.spawnPhase === "not_started") return { ok: true, state: "not_started", ownershipId };
  if (record.state === "stopped" || record.spawnPhase === "terminated_verified") return { ok: true, state: "terminated_verified", ownershipId };
  if (record.state === "launch_unresolved") return { ok: false, state: "launch_unresolved", reasonCode: REASON_CODES.LAUNCH_UNRESOLVED, ownershipId };
  if (record.state === "ownership_lost" || record.spawnPhase === "ownership_lost") return { ok: false, state: "ownership_lost", reasonCode: REASON_CODES.HARNESS_LOST, ownershipId };

  const budgetMs = options.budgetMs || 3000;
  const pollMs = options.pollIntervalMs || 100;
  const commandTimeoutMs = options.commandTimeoutMs || 500;
  // SEC-P1F : jamais de retour arriere d'un etat explicite (spawn_late /
  // spawn_abandoning / running) vers un etat generique.
  if (record.state === "starting") enterSpawnLate(record);
  record.spawnReconcilePromise = (async () => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      // SEC-P0.7 Blocker #3 : un stopTracked() concurrent peut avoir fait
      // converger `record` vers un etat terminal PENDANT cette boucle — on
      // reflete ici la verite deja etablie ailleurs, jamais une nouvelle
      // decision.
      if (TERMINAL_STATES.has(record.state)) {
        if (record.state === "stopped") {
          if (record.spawnPhase === "not_started") return { ok: true, state: "not_started", ownershipId, result: record.stopResult };
          record.spawnPhase = "terminated_verified";
          return { ok: true, state: "terminated_verified", ownershipId, result: record.stopResult };
        }
        if (record.state === "launch_unresolved") {
          return { ok: false, state: "launch_unresolved", reasonCode: REASON_CODES.LAUNCH_UNRESOLVED, ownershipId, result: record.stopResult };
        }
        return { ok: false, state: "ownership_lost", reasonCode: REASON_CODES.HARNESS_LOST, ownershipId, result: record.stopResult };
      }
      if (record.harnessExited || !record.harnessProcess) {
        // Pendant un lancement tardif, l'evenement exit tranche lui-meme
        // (apres lecture complete du flux) : on attend sa decision.
        if (LATE_SPAWN_STATES.has(record.state)) {
          await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
          continue;
        }
        record.spawnPhase = "ownership_lost";
        record.state = "ownership_lost";
        record.stopResult = buildOwnershipLostResult(record);
        return { ok: false, state: "ownership_lost", reasonCode: REASON_CODES.HARNESS_LOST, ownershipId };
      }
      try {
        const status = await sendCommandRaw(record, { cmd: "status" }, Math.min(commandTimeoutMs, Math.max(1, deadline - Date.now())));
        if (status && status.type === "status" && Array.isArray(status.pids)) {
          const statusPids = normalizePidList(status.pids);
          if (statusPids.length > 0) {
            if (record.state === "spawn_abandoning") {
              // Annulation en cours : PIDs retenus pour la verification de
              // la terminaison, jamais une execution declaree en cours.
              record.knownPids = statusPids;
            } else {
              record.rootPid = record.rootPid || statusPids[0];
              record.knownPids = statusPids;
              record.spawnPhase = "owned_running";
              record.state = "running";
              finishLaunch(record);
              return { ok: true, state: "owned_running", ownershipId, rootPid: record.rootPid, pids: record.knownPids };
            }
          } else {
            const result = applyConfirmedTermination(record, { pidsBefore: [], pidsAfter: [] });
            record.spawnPhase = "terminated_verified";
            return { ok: true, state: "terminated_verified", ownershipId, result };
          }
        }
      } catch (err) {
        if (TERMINAL_STATES.has(record.state)) continue; // re-evalue au sommet de boucle, voir ci-dessus
        if (record.harnessExited && !LATE_SPAWN_STATES.has(record.state)) {
          record.spawnPhase = "ownership_lost";
          record.state = "ownership_lost";
          record.stopResult = buildOwnershipLostResult(record);
          return { ok: false, state: "ownership_lost", reasonCode: REASON_CODES.HARNESS_LOST, ownershipId };
        }
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    // SEC-P1F : budget epuise. Tant que le harnais est vivant, ce n'est
    // JAMAIS une preuve de perte : resultat NON terminal (la deadline du
    // lancement tardif reste l'unique borne qui tranche).
    if (TERMINAL_STATES.has(record.state)) {
      return { ok: record.state === "stopped", state: record.state === "stopped" ? "terminated_verified" : record.state, ownershipId, result: record.stopResult };
    }
    if (!record.harnessExited && record.harnessProcess) {
      return { ok: false, state: record.state, reasonCode: REASON_CODES.SPAWN_RECONCILING, ownershipId };
    }
    if (LATE_SPAWN_STATES.has(record.state)) {
      return { ok: false, state: record.state, reasonCode: REASON_CODES.SPAWN_RECONCILING, ownershipId };
    }
    record.spawnPhase = "ownership_lost";
    record.state = "ownership_lost";
    record.stopResult = buildOwnershipLostResult(record);
    return { ok: false, state: "ownership_lost", reasonCode: REASON_CODES.HARNESS_LOST, ownershipId };
  })();
  try {
    return await record.spawnReconcilePromise;
  } finally {
    record.spawnReconcilePromise = null;
  }
}

// Coeur de stopTracked. SEC-P0.7A-FIX1 : un echec ne fige l'ownership en
// etat TERMINAL ("ownership_lost") QUE si la mort du harnais est
// effectivement confirmee (record.harnessExited / rejet HARNESS_LOST).
// Tout le reste (timeout de reponse, terminaison rapportee incomplete par
// le harnais lui-meme encore vivant) reste "stop_unconfirmed" : un appel
// ulterieur re-essaiera sur EXACTEMENT le meme harnais/job.
async function doStop(record, timeoutMs) {
  if (TERMINAL_STATES.has(record.state)) return record.stopResult;

  // SEC-P1F : Stop pendant un lancement tardif = arret DIFFERE. Annulation
  // (marqueur prive + EOF sur le stdin du harnais proprietaire), puis attente
  // BORNEE (timeoutMs) d'une issue prouvee. Sans preuve : resultat
  // explicitement en attente, jamais un succes, etat non modifie.
  if (LATE_SPAWN_STATES.has(record.state)) {
    abandonLaunch(record);
    await waitForLaunchSettled(record, timeoutMs);
    if (TERMINAL_STATES.has(record.state)) return record.stopResult;
    return {
      ok: false,
      reasonCode: REASON_CODES.STOP_DEFERRED,
      ownershipId: record.ownershipId,
      state: record.state,
      pending: true,
      message: "Arret demande pendant un lancement tardif : annulation en cours, terminaison pas encore verifiee.",
    };
  }

  record.state = "stopping";

  let statusMsg;
  try {
    statusMsg = await sendCommandRaw(record, { cmd: "status" }, timeoutMs);
  } catch (err) {
    if (err.alreadyTerminal) return record.stopResult;
    return handleStopError(record, err);
  }

  if (statusMsg && statusMsg.type === "status" && normalizePidList(statusMsg.pids).length === 0) {
    return applyConfirmedTermination(record, { pidsBefore: [], pidsAfter: [] });
  }

  let termMsg;
  try {
    termMsg = await sendCommandRaw(record, { cmd: "terminate" }, timeoutMs);
  } catch (err) {
    if (err.alreadyTerminal) return record.stopResult;
    return handleStopError(record, err);
  }

  const pidsBefore = normalizePidList(termMsg && termMsg.pidsBefore);
  const pidsAfter = normalizePidList(termMsg && termMsg.pidsAfter);
  // Verification independante cote Node (invariants #6/#7) : ne fait jamais
  // confiance au seul rapport du harnais — reverifie chaque PID connu via
  // une primitive OS distincte (process.kill(pid, 0)), jamais une simple
  // absence d'exception au niveau du harnais.
  const stillAlive = pidsBefore.filter(isPidAlive);
  record.knownPids = pidsBefore;

  if (pidsBefore.length === 0 || (termMsg && termMsg.ok && pidsAfter.length === 0 && stillAlive.length === 0)) {
    return applyConfirmedTermination(record, { pidsBefore, pidsAfter });
  }

  // Le harnais a repondu (il est donc toujours vivant et son job toujours
  // ouvert), mais la terminaison n'est PAS confirmee complete. Ce n'est PAS
  // une preuve de perte de capacite : le harnais lui-meme reste dans sa
  // boucle de commandes, job ouvert, pret pour un retry. Etat recuperable.
  const result = stillAlive.length > 0 && stillAlive.length < pidsBefore.length
    ? { ok: false, reasonCode: REASON_CODES.PARTIAL, ownershipId: record.ownershipId, pidsBefore, pidsAfter, stillAlive }
    : {
        ok: false,
        reasonCode: REASON_CODES.KILL_FAILED,
        ownershipId: record.ownershipId,
        pidsBefore,
        pidsAfter,
        stillAlive,
        win32Error: termMsg && termMsg.win32Error,
      };
  record.state = "stop_unconfirmed";
  record.stopResult = result;
  return result;
}

// Applique une confirmation de terminaison reussie (pidsBefore vide =
// ALREADY_EXITED, ou pidsAfter vide apres un "terminate" reussi) : fige
// l'ownership en etat terminal "stopped" et ferme le harnais cote Node.
// Partagee entre le flux normal de doStop ET le traitement d'une reponse
// "terminated" tardive/non appariee (voir le handler `rl.on("line")`) —
// dans les deux cas, la source est necessairement NOTRE PROPRE harnais.
function applyConfirmedTermination(record, { pidsBefore, pidsAfter }) {
  const result = {
    ok: true,
    reasonCode: pidsBefore.length === 0 ? REASON_CODES.ALREADY_EXITED : undefined,
    ownershipId: record.ownershipId,
    pidsBefore,
    pidsAfter,
  };
  record.knownPids = pidsBefore;
  record.state = "stopped";
  record.spawnPhase = "terminated_verified";
  record.stopResult = result;
  record.tombstonedAt = Date.now();
  closeHarness(record);
  // SEC-P0.7 Blocker #3 : a partir d'ici, plus aucune commande ne sera
  // jamais emise pour cette ownership (TERMINAL_STATES) — debloque
  // immediatement toute commande encore en attente (ex. un `status` de
  // reconcileSpawn en vol concurrent), libere les references lourdes
  // (callbacks/flux/harnais), puis applique la politique de retention
  // bornee des tombstones SAFE. Ordre delibere : les deux premiers
  // n'inspectent jamais `trees` (sur), le dernier peut supprimer CE record
  // lui-meme (ou d'autres plus anciens) si la borne est depassee.
  rejectStalePending(record);
  releaseHeavyResources(record);
  pruneSafeTombstones();
  return result;
}

function buildOwnershipLostResult(record) {
  return {
    ok: false,
    reasonCode: REASON_CODES.HARNESS_LOST,
    ownershipId: record.ownershipId,
    message:
      "Le harnais (et donc le seul handle du Job Object) s'est reellement arrete : capacite de terminaison perdue de facon irrecuperable pour cette ownership. Jamais compense par un mecanisme base sur le PID/nom.",
  };
}

// Traite l'echec d'un sendCommandRaw (timeout de reponse OU harnais
// confirme mort). Les deux cas sont traites tres differemment :
//   - STOP_TIMEOUT (le harnais n'a pas eu le temps de repondre) : jamais de
//     kill du harnais ici, jamais d'etat terminal. Recuperable.
//   - HARNESS_LOST (le processus harnais est REELLEMENT sorti — l'evenement
//     `exit` a deja mis record.harnessExited a true et bascule l'etat en
//     "ownership_lost" avant meme d'arriver ici) : terminal, irrecuperable.
function handleStopError(record, err) {
  // Re-verification FRAICHE avant d'interpreter quoi que ce soit : entre le
  // moment ou CET appel a commence (et a vu un etat non-terminal) et celui
  // ou son propre echec est traite ICI, une confirmation de succes tardive
  // et non appariee (voir `rl.on("line")`/applyConfirmedTermination) a pu
  // arriver de facon totalement asynchrone et deja enregistrer un succes
  // reel. Un succes deja constate ne doit JAMAIS etre ecrase par un echec
  // qui n'a plus lieu d'etre — race identifiee et corrigee pendant
  // SEC-P0.7A-FIX1 (voir test "repeated timeout").
  if (record.state === "stopped") return record.stopResult;

  const reasonCode = (err && err.reasonCode) || REASON_CODES.STOP_TIMEOUT;

  if (reasonCode === REASON_CODES.HARNESS_LOST || record.harnessExited) {
    // Le handler `exit` a normalement deja positionne record.state /
    // record.stopResult (voir plus haut) ; on les (re)pose ici aussi par
    // robustesse, au cas ou ce chemin serait atteint avant que l'evenement
    // `exit` n'ait fini de se propager.
    const result = record.stopResult && record.stopResult.reasonCode === REASON_CODES.HARNESS_LOST
      ? record.stopResult
      : buildOwnershipLostResult(record);
    record.state = "ownership_lost";
    record.stopResult = result;
    return result;
  }

  // Simple timeout de reponse : le harnais est presume toujours vivant
  // (aucune preuve du contraire). On ne le touche pas. Etat recuperable :
  // un stopTracked ulterieur re-essaiera sur ce meme harnais/job.
  const result = {
    ok: false,
    reasonCode: REASON_CODES.STOP_TIMEOUT,
    ownershipId: record.ownershipId,
    message: err && err.message,
  };
  record.state = "stop_unconfirmed";
  record.stopResult = result;
  return result;
}

// stopTracked(ownershipId, options) -> { ok, reasonCode?, pidsBefore?, pidsAfter?, ... }
//
// Idempotent sur SUCCES (invariant #8) : une fois "stopped", tout appel
// ulterieur renvoie le meme resultat mis en cache sans jamais re-emettre de
// commande. Sur un ECHEC recuperable ("stop_unconfirmed"), au contraire, un
// appel ulterieur RE-ESSAIE reellement (SEC-P0.7A-FIX1) — toujours scope a
// exactement le meme ownershipId/harnais/job, jamais un mecanisme plus
// large. Les appels concurrents sur le meme ownership restent serialises
// via record.commandChain : jamais deux tentatives en vol simultanement sur
// le meme harnais.
async function stopTracked(ownershipId, options = {}) {
  const timeoutMs = options.timeoutMs || 5000;
  const record = trees.get(ownershipId);
  if (!record) {
    return { ok: false, reasonCode: REASON_CODES.UNTRACKED, ownershipId };
  }
  const next = record.commandChain.then(
    () => doStop(record, timeoutMs),
    () => doStop(record, timeoutMs)
  );
  record.commandChain = next;
  return next;
}

// verifyTerminated(ownershipId, options) -> { ok, reasonCode?, remainingPids?, checkedPids }
//
// Verification INDEPENDANTE de stopTracked : ne parle jamais au harnais
// (qui peut deja etre mort, ou juste lent a repondre), ne fait que
// reinterroger l'OS directement pour chaque PID historiquement connu de
// cette ownership. Utile pour reconfirmer un arret, ou pour attendre une
// terminaison lente sans reemettre de commande.
async function verifyTerminated(ownershipId, options = {}) {
  const timeoutMs = options.timeoutMs || 5000;
  const pollIntervalMs = options.pollIntervalMs || 100;
  const record = trees.get(ownershipId);
  if (!record) {
    return { ok: false, reasonCode: REASON_CODES.UNTRACKED, ownershipId };
  }

  // SEC-P1F : un lancement tardif ou non resolu n'a pas de liste de PIDs
  // fiable — jamais une verification "vide" presentee comme un succes.
  if (LATE_SPAWN_STATES.has(record.state) || record.state === "launch_unresolved") {
    return {
      ok: false,
      reasonCode: record.state === "launch_unresolved" ? REASON_CODES.LAUNCH_UNRESOLVED : REASON_CODES.SPAWN_RECONCILING,
      ownershipId,
      state: record.state,
    };
  }

  const pidsToCheck = record.knownPids.length ? record.knownPids : record.rootPid ? [record.rootPid] : [];
  const deadline = Date.now() + timeoutMs;
  let remaining = pidsToCheck.filter(isPidAlive);
  while (remaining.length > 0 && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(pollIntervalMs);
    remaining = pidsToCheck.filter(isPidAlive);
  }

  if (remaining.length === 0) {
    return { ok: true, ownershipId, checkedPids: pidsToCheck };
  }
  return {
    ok: false,
    reasonCode: REASON_CODES.STOP_TIMEOUT,
    ownershipId,
    remainingPids: remaining,
    checkedPids: pidsToCheck,
  };
}

// getOwnershipState(ownershipId) -> snapshot securise (jamais l'objet
// ChildProcess brut) ou null si totalement inconnu/oublie. Introspection
// uniquement — jamais utilise pour decider d'une terminaison.
function getOwnershipState(ownershipId) {
  const record = trees.get(ownershipId);
  if (!record) return null;
  return {
    ownershipId: record.ownershipId,
    state: record.state,
    spawnPhase: record.spawnPhase,
    rootPid: record.rootPid,
    harnessPid: record.harnessPid,
    harnessAvailable: !record.harnessExited,
    startedAt: record.startedAt,
    knownPids: [...record.knownPids],
  };
}

// forgetOwnership(ownershipId) -> boolean (true si un enregistrement a ete
// retire). Nettoyage EXPLICITE et volontaire, jamais automatique : une
// suppression automatique apres arret casserait l'idempotence de
// stopTracked/verifyTerminated. Ne fait rien (renvoie false) tant que
// l'ownership n'est pas dans un etat TERMINAL ("stopped"/"ownership_lost")
// — en particulier jamais pendant "stop_unconfirmed" (un retry doit encore
// rester possible) ni pendant une operation en vol. Ne contient aucun appel
// kill/terminate : une suppression ne peut donc jamais devenir un
// mecanisme de terminaison non correle.
function forgetOwnership(ownershipId) {
  const record = trees.get(ownershipId);
  if (!record) return false;
  if (!TERMINAL_STATES.has(record.state)) return false;
  trees.delete(ownershipId);
  return true;
}

// SEC-P0.7B-FIX1 : diagnostic en LECTURE SEULE pour le garde-fou permanent de
// taille de charge -EncodedCommand (voir test/processTree.test.js, revue
// independante SEC-P0.7B : ~23% de marge seulement sous la limite Windows
// CreateProcess). N'ajoute AUCUN comportement a spawnTracked lui-meme —
// HARNESS_SCRIPT est un gabarit statique (protocole stdin/stdout ; commande
// et arguments de l'agent ne sont jamais concatenes dans le script), donc un
// seuil statique est correct ici. Seuil delibérement conservateur (~85% de
// la limite reelle) : suffisamment sous la limite pour absorber la
// croissance future du harnais SANS s'en approcher dangereusement.
const WINDOWS_COMMAND_LINE_LIMIT_CHARS = 32767;
const MAX_ENCODED_COMMAND_CHARS = 28000;
function getEncodedCommandSize() {
  const encoded = Buffer.from(HARNESS_SCRIPT, "utf16le").toString("base64");
  return {
    scriptChars: HARNESS_SCRIPT.length,
    encodedChars: encoded.length,
    maxEncodedChars: MAX_ENCODED_COMMAND_CHARS,
    windowsLimitChars: WINDOWS_COMMAND_LINE_LIMIT_CHARS,
  };
}

// --- SEC-P0.7 Blocker #3 : introspection TEST-ONLY ------------------------
//
// Lecture seule, jamais appelee par server.js/teamService.js/l'UI — sert
// uniquement a demontrer deterministiquement les bornes de retention (voir
// test/processTreeRetention.test.js) sans dependre de process.memoryUsage()
// (bruite, non deterministe, et ne distingue pas "combien de records" de
// "combien de memoire" reellement bornee).
function __getRetentionSnapshotForTests() {
  let live = 0;
  let safeTombstones = 0;
  let ownershipLost = 0;
  let pendingResolvers = 0;
  let retainedCallbacks = 0;
  for (const record of trees.values()) {
    pendingResolvers += record.pendingResolvers.size;
    if (record.onStdout || record.onStderr || record.onExit) retainedCallbacks++;
    if (record.state === "stopped") safeTombstones++;
    else if (record.state === "ownership_lost") ownershipLost++;
    else live++;
  }
  return { totalRecords: trees.size, live, safeTombstones, ownershipLost, pendingResolvers, retainedCallbacks };
}

// Debug detaille d'UN enregistrement, reserve aux tests (jamais expose via
// getOwnershipState(), qui reste le seul instantane "production-safe").
function __getRecordDebugForTests(ownershipId) {
  const record = trees.get(ownershipId);
  if (!record) return null;
  return {
    state: record.state,
    spawnPhase: record.spawnPhase,
    heavyReleased: record.heavyReleased,
    tombstonedAt: record.tombstonedAt,
    hasOnStdout: !!record.onStdout,
    hasOnStderr: !!record.onStderr,
    hasOnExit: !!record.onExit,
    hasRl: !!record.rl,
    hasHarnessProcess: !!record.harnessProcess,
    pendingResolverCount: record.pendingResolvers.size,
    stderrTailLength: record.stderrTail.length,
    // SEC-P1F : indicateurs du lancement tardif (jamais le chemin prive).
    launchCancelRequested: !!(record.launch && record.launch.cancelRequested),
    launchEofSent: !!(record.launch && record.launch.eofSent),
    launchArtifactsPresent: !!(record.launch && record.launch.cancelDir),
    launchTimersArmed: !!(record.launch && (record.launch.deadlineTimer || record.launch.unresolvedTimer)),
  };
}

// Permet aux tests de forcer une eviction deterministe (cardinalite/TTL)
// sans creer des centaines d'executions ni attendre 15 minutes reelles.
// Appeler sans argument (ou avec des valeurs non-finies) restaure les
// defauts de production.
// SEC-P1F : reserve aux tests (R6) — soumet une ligne au traitement reel
// d'un record existant, exactement comme si le harnais l'avait ecrite.
// N'est appele par aucun module de production.
function __injectHarnessLineForTests(ownershipId, line) {
  const record = trees.get(ownershipId);
  if (!record || typeof record.handleLine !== "function") return false;
  record.handleLine(line);
  return true;
}

function __setRetentionLimitsForTests(overrides = {}) {
  retentionConfig.maxCount = Number.isFinite(overrides.maxCount) ? overrides.maxCount : DEFAULT_SAFE_TOMBSTONE_MAX_COUNT;
  retentionConfig.ttlMs = Number.isFinite(overrides.ttlMs) ? overrides.ttlMs : DEFAULT_SAFE_TOMBSTONE_TTL_MS;
}

module.exports = {
  REASON_CODES,
  spawnTracked,
  reconcileSpawn,
  stopTracked,
  verifyTerminated,
  getOwnershipState,
  forgetOwnership,
  getEncodedCommandSize,
  DEFAULT_SAFE_TOMBSTONE_MAX_COUNT,
  DEFAULT_SAFE_TOMBSTONE_TTL_MS,
  __getRetentionSnapshotForTests,
  __getRecordDebugForTests,
  __setRetentionLimitsForTests,
  __injectHarnessLineForTests,
};
