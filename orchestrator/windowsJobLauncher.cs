using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public sealed class PTNativeRelay
{
  private readonly TextWriter writer;
  private readonly object gate = new object();
  public PTNativeRelay(TextWriter w) { writer = w; }
  public void Write(string value) { lock (gate) { writer.WriteLine(value); writer.Flush(); } }
  public void WriteLine(string value) { Write(value); }
}

public sealed class PTTrackedProcess
{
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const uint HANDLE_FLAG_INHERIT = 0x00000001;
  private const uint WAIT_OBJECT_0 = 0x00000000;
  private const uint WAIT_TIMEOUT = 0x00000102;
  private const uint INFINITE = 0xffffffff;
  private const uint STILL_ACTIVE = 259;
  private const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
  private const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000d;
  private const uint GENERIC_READ = 0x80000000;
  private const uint FILE_SHARE_READ = 0x00000001;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)] private struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
  [StructLayout(LayoutKind.Sequential)] private struct STARTUPINFO
  {
    public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars;
    public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] private struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES attrs, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string path, uint access, uint share, ref SECURITY_ATTRIBUTES attrs, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr job, uint code);

  public int Pid { get; private set; }
  public IntPtr ProcessHandle { get; private set; }
  public string StartStage { get; private set; }
  private readonly PTNativeRelay relay;
  private readonly ManualResetEventSlim published = new ManualResetEventSlim(false);
  private IntPtr stdoutRead = IntPtr.Zero, stderrRead = IntPtr.Zero, stdinWrite = IntPtr.Zero;
  private bool jobAssociated;

  public PTTrackedProcess(PTNativeRelay r) { relay = r; }

  private static string Q(string s)
  {
    if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '\n', '\r', '"' }) < 0) return s;
    var b = new StringBuilder("\""); int slash = 0;
    foreach (char c in s) {
      if (c == '\\') { slash++; continue; }
      if (c == '"') { b.Append('\\', slash * 2 + 1); b.Append('"'); slash = 0; continue; }
      b.Append('\\', slash); slash = 0; b.Append(c);
    }
    b.Append('\\', slash * 2); b.Append('"'); return b.ToString();
  }

  // SEC-P0.7 CRITICAL FIX (audit "Codex .cmd injection") : quand la cible est
  // un .cmd/.bat, ce module invoque necessairement cmd.exe comme interprete
  // INTERMEDIAIRE (voir ci-dessous). Le "quoting" standard CreateProcess (Q(),
  // correct pour un decoupage argv par le programme CIBLE) ne protege PAS
  // contre la reinterpretation de la ligne ENTIERE par CET interprete
  // intermediaire : cmd.exe reconnait `&`/`|`/`^`/`%`/`<`/`>`/retours-charrier
  // independamment des guillemets qui l'entourent (comportement documente,
  // c'est exactement la classe de vulnerabilite que `cross-spawn` — deja une
  // dependance de ce projet — existe pour eviter cote Node). Une tentative
  // d'echappement "au mieux" de ces caracteres a ete deliberement ECARTEE
  // ici : le comportement de cmd.exe pour le caret a l'INTERIEUR d'une region
  // entre guillemets varie selon le contexte/la version, et `%`/`!`
  // (expansion differee) peuvent etre interpretes par le SCRIPT .cmd/.bat
  // cible lui-meme, hors du controle de ce lanceur — un jeu d'echappement
  // incorrect serait pire qu'aucune protection (fausse confiance). La
  // defense retenue est donc un REFUS EXPLICITE (fail-closed), jamais une
  // tentative d'echappement non prouvee : tout appelant dont un argument
  // (ou le chemin resolu lui-meme) contiendrait un de ces caracteres pour une
  // cible .cmd/.bat doit transporter ce contenu par un canal qui n'est
  // JAMAIS reinterprete par cmd.exe (voir stdinFilePath ci-dessous, utilise
  // par server.js pour le prompt Codex — la securite du prompt Codex NE
  // DEPEND JAMAIS de cette fonction, puisque le prompt n'atteint plus jamais
  // l'argv). Ce refus est une defense en profondeur pour tout argument de
  // controle residuel eventuel, jamais le mecanisme dont depend la securite
  // du prompt.
  private static readonly char[] CMD_DANGEROUS_CHARS = new[] { '&', '|', '^', '%', '<', '>', '\r', '\n' };

  private static void AssertSafeForCmdWrapping(string command, string[] args)
  {
    if (command.IndexOfAny(CMD_DANGEROUS_CHARS) >= 0) {
      throw new InvalidOperationException("Refus (SEC-P0.7) : le chemin resolu vers une cible .cmd/.bat contient un metacaractere cmd.exe ; aucun echappement n'est jamais tente pour cette classe de risque.");
    }
    foreach (var a in args) {
      if (a != null && a.IndexOfAny(CMD_DANGEROUS_CHARS) >= 0) {
        throw new InvalidOperationException("Refus (SEC-P0.7) : un argument destine a une cible .cmd/.bat contient un metacaractere cmd.exe (&|^%<>\\r\\n) ; utiliser un transport qui n'est jamais reinterprete par cmd.exe (ex. stdinFilePath) plutot qu'un argument de ligne de commande.");
      }
    }
  }

  private static string BuildCommand(string command, string[] args, out string application)
  {
    string ext = Path.GetExtension(command).ToLowerInvariant();
    if (ext == ".cmd" || ext == ".bat") {
      AssertSafeForCmdWrapping(command, args);
      application = Path.Combine(Environment.SystemDirectory, "cmd.exe");
      var inner = new StringBuilder(Q(command));
      foreach (var a in args) inner.Append(' ').Append(Q(a));
      return Q(application) + " /d /s /c \"" + inner + "\"";
    }
    application = command;
    var line = new StringBuilder(Q(command));
    foreach (var a in args) line.Append(' ').Append(Q(a));
    return line.ToString();
  }

  private static IntPtr MakeEnvironment(IDictionary overrides)
  {
    var map = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) map[(string)e.Key] = Convert.ToString(e.Value);
    if (overrides != null) foreach (DictionaryEntry e in overrides) map[Convert.ToString(e.Key)] = Convert.ToString(e.Value);
    var b = new StringBuilder();
    foreach (var e in map) b.Append(e.Key).Append('=').Append(e.Value).Append('\0');
    b.Append('\0');
    IntPtr p = Marshal.StringToHGlobalUni(b.ToString());
    return p;
  }

  private static void Close(ref IntPtr h) { if (h != IntPtr.Zero) { CloseHandle(h); h = IntPtr.Zero; } }

  private void CleanupBootstrap(IntPtr job, IntPtr thread, ref PROCESS_INFORMATION pi, IntPtr attr, IntPtr env, IntPtr[] allHandles)
  {
    if (pi.hProcess != IntPtr.Zero) {
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 3000);
      StartStage = "terminated_verified";
    }
    Close(ref pi.hThread); Close(ref pi.hProcess);
    if (allHandles != null) foreach (var h in allHandles) { if (h != IntPtr.Zero) CloseHandle(h); }
    Close(ref stdoutRead); Close(ref stderrRead); Close(ref stdinWrite);
    Close(ref job);
  }

  // SEC-P0.7 CRITICAL FIX : `stdinFilePath`, si fourni (chemin absolu deja
  // valide cote Node, voir processTree.js), devient le hStdInput REEL du
  // processus trackee — ouvert AVANT CreateProcessW, inherite atomiquement
  // avec les autres handles via PROC_THREAD_ATTRIBUTE_HANDLE_LIST, jamais
  // ecrit dans un pipe pilote par CE lanceur (aucun risque de deadlock
  // d'ecriture, EOF automatique en fin de fichier). Sert a transporter un
  // contenu potentiellement dangereux (ex. le prompt Codex) SANS jamais le
  // faire transiter par la ligne de commande — voir server.js/AGENT_COMMANDS
  // .codex, qui passe desormais le marqueur litteral "-" plutot que le
  // contenu reel. Absent/vide : pipe stdin classique dont l'extremite
  // d'ecriture parent est fermee immediatement apres CreateProcessW ;
  // l'enfant non interactif recoit donc un EOF propre, jamais un pipe ouvert
  // indefiniment (voir le Close(stdinWrite) avant ResumeThread ci-dessous).
  public int Start(IntPtr job, string command, string[] args, string cwd, IDictionary env, string readyPath, string releasePath, bool forceAssociationFailure, bool forceResumeFailure, string stdinFilePath)
  {
    jobAssociated = false;
    StartStage = "not_started";
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
    bool useStdinFile = !String.IsNullOrEmpty(stdinFilePath);
    IntPtr stdinRead = IntPtr.Zero, stdinFileHandle = IntPtr.Zero, stdoutWrite = IntPtr.Zero, stderrWrite = IntPtr.Zero, attr = IntPtr.Zero, envPtr = IntPtr.Zero, handleList = IntPtr.Zero, jobList = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    IntPtr[] owned = null;
    try {
      if (useStdinFile) {
        // Echoue tot, avant toute creation de pipe/attribut/Job : une source
        // stdin manquante/illisible ne doit jamais laisser un processus
        // partiellement prepare — StartStage reste "not_started" (aucun
        // CreateProcessW n'a encore ete tente).
        stdinFileHandle = CreateFileW(stdinFilePath, GENERIC_READ, FILE_SHARE_READ, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (stdinFileHandle == INVALID_HANDLE_VALUE || stdinFileHandle == IntPtr.Zero) { stdinFileHandle = IntPtr.Zero; throw new InvalidOperationException("Opening stdin source file failed: " + Marshal.GetLastWin32Error()); }
      } else {
        if (!CreatePipe(out stdinRead, out stdinWrite, ref sa, 0)) throw new InvalidOperationException("CreatePipe failed: " + Marshal.GetLastWin32Error());
        SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0);
      }
      if (!CreatePipe(out stdoutRead, out stdoutWrite, ref sa, 0) || !CreatePipe(out stderrRead, out stderrWrite, ref sa, 0)) throw new InvalidOperationException("CreatePipe failed: " + Marshal.GetLastWin32Error());
      SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0); SetHandleInformation(stderrRead, HANDLE_FLAG_INHERIT, 0);
      IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      attr = Marshal.AllocHGlobal(size.ToInt32());
      if (!InitializeProcThreadAttributeList(attr, 2, 0, ref size)) throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
      // Liste explicite des SEULS handles inherites par l'enfant (voir
      // PROC_THREAD_ATTRIBUTE_HANDLE_LIST ci-dessous) : le handle de fichier
      // stdin (s'il est utilise) y prend EXACTEMENT la meme place que le
      // pipe stdinRead qu'il remplace — jamais un handle de plus.
      IntPtr stdinInheritedHandle = useStdinFile ? stdinFileHandle : stdinRead;
      owned = new[] { stdinInheritedHandle, stdoutWrite, stderrWrite };
      handleList = Marshal.AllocHGlobal(IntPtr.Size * owned.Length); for (int i = 0; i < owned.Length; i++) Marshal.WriteIntPtr(handleList, i * IntPtr.Size, owned[i]);
      jobList = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobList, 0, job);
      if (!UpdateProcThreadAttribute(attr, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleList, (IntPtr)(IntPtr.Size * owned.Length), IntPtr.Zero, IntPtr.Zero) || !UpdateProcThreadAttribute(attr, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_JOB_LIST, jobList, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
      string app; var cmd = new StringBuilder(BuildCommand(command, args, out app)); envPtr = MakeEnvironment(env);
      var si = new STARTUPINFOEX(); si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX)); si.StartupInfo.dwFlags = (int)STARTF_USESTDHANDLES; si.StartupInfo.hStdInput = stdinInheritedHandle; si.StartupInfo.hStdOutput = stdoutWrite; si.StartupInfo.hStdError = stderrWrite; si.lpAttributeList = attr;
      if (!CreateProcessW(app, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, envPtr, String.IsNullOrEmpty(cwd) ? null : cwd, ref si, out pi)) throw new InvalidOperationException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
      StartStage = "owned_suspended";
      // Le parent n'alimente jamais le pipe stdin par defaut. Fermer son
      // extremite d'ecriture DES que l'enfant a herite de stdinRead est donc
      // indispensable : sinon l'enfant ne voit jamais EOF (Claude attend
      // trois secondes puis affiche "no stdin data received") et le handle
      // reste en plus ouvert jusqu'a la mort du harnais. Le transport fichier
      // Codex reste strictement inchange : stdinWrite vaut alors zero.
      Close(ref stdinRead); Close(ref stdinFileHandle); Close(ref stdinWrite); Close(ref stdoutWrite); Close(ref stderrWrite);
      bool inJob; if (!IsProcessInJob(pi.hProcess, job, out inJob) || !inJob) throw new InvalidOperationException("Job association verification failed: " + Marshal.GetLastWin32Error());
      jobAssociated = true;
      if (forceAssociationFailure) throw new InvalidOperationException("injected Job association failure");
      Pid = pi.dwProcessId; ProcessHandle = pi.hProcess;
      if (!String.IsNullOrEmpty(readyPath)) File.WriteAllText(readyPath, "ready");
      if (!String.IsNullOrEmpty(releasePath)) { var until = DateTime.UtcNow.AddSeconds(10); while (!File.Exists(releasePath) && DateTime.UtcNow < until) Thread.Sleep(10); if (!File.Exists(releasePath)) throw new TimeoutException("pre-resume gate timeout"); }
      if (forceResumeFailure) throw new InvalidOperationException("ResumeThread injected failure");
      uint previous = ResumeThread(pi.hThread); if (previous != 1) throw new InvalidOperationException("ResumeThread failed: " + Marshal.GetLastWin32Error());
      StartStage = "owned_running";
      StartReaders(pi.hProcess); Close(ref pi.hThread); return Pid;
    } catch {
      if (jobAssociated) {
        TerminateJobObject(job, 1);
        if (pi.hProcess != IntPtr.Zero) WaitForSingleObject(pi.hProcess, 3000);
      }
      CleanupBootstrap(job, pi.hThread, ref pi, attr, envPtr, owned); throw;
    }
    finally {
      if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
      if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
      if (attr != IntPtr.Zero) { try { DeleteProcThreadAttributeList(attr); } catch {} try { Marshal.FreeHGlobal(attr); } catch {} }
      if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
    }
  }

  private void StartReaders(IntPtr process)
  {
    Task.Run(() => ReadPipe(stdoutRead, "stdout")); Task.Run(() => ReadPipe(stderrRead, "stderr"));
    Task.Run(() => { WaitForSingleObject(process, INFINITE); uint code; GetExitCodeProcess(process, out code); published.Wait(); relay.Write("{\"type\":\"exited\",\"pid\":" + Pid + ",\"code\":" + code + "}"); IntPtr h = ProcessHandle; Close(ref h); ProcessHandle = IntPtr.Zero; });
  }
  private void ReadPipe(IntPtr handle, string type)
  {
    try { using (var fs = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(handle, true), FileAccess.Read, 4096, false)) using (var sr = new StreamReader(fs, new UTF8Encoding(false))) { string line; while ((line = sr.ReadLine()) != null) { published.Wait(); relay.Write("{\"type\":\"" + type + "\",\"pid\":" + Pid + ",\"data\":" + Json(line) + "}"); } } } catch { }
  }
  private static string Json(string s) { return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\""; }
  public void PublishSpawned() { published.Set(); }
}
