// Painel do ERP PatoBoia: abre e fecha o servidor sem usar o start.bat.
//
// Usa o que já existe, sem mudar o comportamento:
//   Abrir  -> schtasks /run /tn "Filamenta ERP"   (a tarefa roda scripts\serve.ps1)
//   Fechar -> schtasks /end /tn "Filamenta ERP" + run.py --stop
// WhatsApp (OpenWA, em <raiz>\openwa): Ligar roda "node dist\main.js" escondido
// (como o abrir-openwa.bat, log em logs\openwa.log); Desligar encerra o node.exe
// que escuta na porta 2785 com taskkill /T. Sem UAC: o OpenWA roda como o usuário.
// Sem a tarefa instalada, Abrir sobe "run.py --no-build" escondido (log em
// logs\painel-server.log) e Fechar usa só "run.py --stop".
// Caixa de ferramenta: serve <raiz>\tools em http://127.0.0.1:8790 com
// "python -m http.server" escondido (log em logs\caixa-ferramenta.log).
//
// A tarefa roda como SYSTEM, então Abrir/Fechar pedem permissão de
// administrador (UAC). O status vem de GET /api/health, que não precisa de senha.
//
// Compilar (Windows, .NET Framework 4 que já vem no sistema):
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe
//     /win32icon:app.ico /out:"ERP PatoBoia.exe" /r:System.Windows.Forms.dll
//     /r:System.Drawing.dll /resource:pato.png,pato.png ErpPainel.cs
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    public const string TaskName = "Filamenta ERP";

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main(string[] args)
    {
        string root = Erp.FindRoot();

        // Modo auxiliar: a mesma exe, já elevada, executa a ação e sai.
        if (args.Length == 2 && args[0] == "--acao")
        {
            if (root == null) return 3;
            return Erp.DoAction(root, args[1]);
        }

        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (root == null)
        {
            MessageBox.Show(
                "Não encontrei a pasta do ERP (run.py).\n\nDeixe este programa na pasta C:\\ERP_patoboiaFinan.",
                "ERP PatoBoia", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        Application.Run(new PainelForm(root));
        return 0;
    }
}

static class Erp
{
    public static string FindRoot()
    {
        var candidates = new[] {
            AppDomain.CurrentDomain.BaseDirectory,
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."),
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."),
            @"C:\ERP_patoboiaFinan",
        };
        foreach (var c in candidates)
        {
            try
            {
                var full = Path.GetFullPath(c);
                if (File.Exists(Path.Combine(full, "run.py"))) return full;
            }
            catch { }
        }
        return null;
    }

    // Mesma regra do run.py: APP_PORT do .env vence o app.config.json.
    public static int ReadPort(string root)
    {
        try
        {
            var env = Path.Combine(root, ".env");
            if (File.Exists(env))
            {
                foreach (var line in File.ReadAllLines(env))
                {
                    var m = Regex.Match(line, @"^\s*APP_PORT\s*=\s*[""']?(\d+)");
                    if (m.Success) return int.Parse(m.Groups[1].Value);
                }
            }
        }
        catch { }
        try
        {
            var cfg = File.ReadAllText(Path.Combine(root, "app.config.json"));
            var m = Regex.Match(cfg, @"""port""\s*:\s*(\d+)");
            if (m.Success) return int.Parse(m.Groups[1].Value);
        }
        catch { }
        return 5001;
    }

    public static bool IsHealthy(int port)
    {
        return HttpOk("http://127.0.0.1:" + port + "/api/health");
    }

    static bool HttpOk(string url)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 1500;
            req.ReadWriteTimeout = 1500;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse())
                return (int)resp.StatusCode == 200;
        }
        catch { return false; }
    }

    public static bool IsAdmin()
    {
        try
        {
            return new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch { return false; }
    }

    public static string Python(string root)
    {
        var venv = Path.Combine(root, @"backend\.venv\Scripts\python.exe");
        return File.Exists(venv) ? venv : "python";
    }

    static int RunHidden(string file, string arguments, string workDir, int timeoutMs)
    {
        try
        {
            var psi = new ProcessStartInfo(file, arguments)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = workDir,
            };
            using (var p = Process.Start(psi))
            {
                if (!p.WaitForExit(timeoutMs)) return -1;
                return p.ExitCode;
            }
        }
        catch { return -2; }
    }

    public static bool TaskExists()
    {
        return RunHidden("schtasks.exe", "/query /tn \"" + Program.TaskName + "\"", Environment.SystemDirectory, 15000) == 0;
    }

    public static int DoOpen(string root)
    {
        if (IsHealthy(ReadPort(root))) return 0;
        if (TaskExists())
            return RunHidden("schtasks.exe", "/run /tn \"" + Program.TaskName + "\"", root, 15000) == 0 ? 0 : 10;

        // Sem tarefa: sobe como o start.bat faria, mas sem janela.
        Directory.CreateDirectory(Path.Combine(root, "logs"));
        try
        {
            var cmd = "/c \"\"" + Python(root) + "\" run.py --no-build > logs\\painel-server.log 2>&1\"";
            var psi = new ProcessStartInfo("cmd.exe", cmd)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = root,
            };
            psi.EnvironmentVariables["PYTHONUTF8"] = "1";
            psi.EnvironmentVariables["PYTHONUNBUFFERED"] = "1";
            Process.Start(psi);
            return 0;
        }
        catch { return 11; }
    }

    public static int DoClose(string root)
    {
        // Primeiro a tarefa (assim ela não conta como falha e não reinicia),
        // depois o run.py --stop encerra o Python que estiver na porta.
        if (TaskExists())
            RunHidden("schtasks.exe", "/end /tn \"" + Program.TaskName + "\"", root, 15000);
        var code = RunHidden(Python(root), "run.py --stop", root, 60000);
        return code == 0 ? 0 : 20;
    }

    public static int DoAction(string root, string action)
    {
        if (action == "abrir") return DoOpen(root);
        if (action == "fechar") return DoClose(root);
        if (action == "reiniciar") return DoRestart(root);
        return 2;
    }

    // Fecha, espera a porta parar de responder e abre de novo (um UAC só).
    public static int DoRestart(string root)
    {
        int port = ReadPort(root);
        int code = DoClose(root);
        if (code != 0 && IsHealthy(port)) return code;
        for (int i = 0; i < 30 && IsHealthy(port); i++) Thread.Sleep(500);
        Thread.Sleep(1000);
        return DoOpen(root);
    }

    // Roda a ação elevada (UAC) quando necessário. Devolve o código de saída
    // ou -1223 se o usuário cancelou o UAC.
    public static int RunAction(string root, string action)
    {
        if (IsAdmin())
            return DoAction(root, action);
        try
        {
            var psi = new ProcessStartInfo(Application.ExecutablePath, "--acao " + action)
            {
                UseShellExecute = true,
                Verb = "runas",
                WorkingDirectory = root,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            using (var p = Process.Start(psi))
            {
                p.WaitForExit();
                return p.ExitCode;
            }
        }
        catch (System.ComponentModel.Win32Exception ex)
        {
            return ex.NativeErrorCode == 1223 ? -1223 : -3;
        }
        catch { return -3; }
    }
    // ------------------------------------------------------------- OpenWA
    // Gateway de WhatsApp local (não oficial), instalado em <raiz>\openwa por
    // scripts\openwa\instalar-openwa.ps1. Roda como o usuário, nunca elevado,
    // por isso estas funções rodam no processo da janela, sem UAC.
    public const int OpenWaPort = 2785;

    public static string OpenWaDir(string root) { return Path.Combine(root, "openwa"); }

    public static bool OpenWaInstalled(string root)
    {
        return File.Exists(Path.Combine(OpenWaDir(root), "dist", "main.js"));
    }

    public static bool OpenWaHealthy()
    {
        return HttpOk("http://127.0.0.1:" + OpenWaPort + "/api/health");
    }

    // Mesmo comando do abrir-openwa.bat (node dist\main.js na pasta openwa),
    // sem janela; a saída vai para logs\openwa.log.
    public static string OpenWaStart(string root)
    {
        if (!OpenWaInstalled(root))
            return "Não instalado: rode scripts\\openwa\\instalar-openwa.ps1.";
        if (OpenWaHealthy()) return null;
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "logs"));
            var psi = new ProcessStartInfo("cmd.exe", "/c \"node dist\\main.js > ..\\logs\\openwa.log 2>&1\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = OpenWaDir(root),
            };
            Process.Start(psi);
            return null;
        }
        catch (Exception ex) { return "Não consegui iniciar: " + ex.Message; }
    }

    // PIDs com a porta em LISTENING (netstat -ano), como o run.py faz.
    static int[] PidsListening(int port)
    {
        var pids = new System.Collections.Generic.HashSet<int>();
        try
        {
            var psi = new ProcessStartInfo("netstat.exe", "-ano -p tcp")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
            };
            using (var p = Process.Start(psi))
            {
                var output = p.StandardOutput.ReadToEnd();
                p.WaitForExit(15000);
                foreach (var raw in output.Split('\n'))
                {
                    var parts = raw.Trim().Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 5 || !parts[0].Equals("TCP", StringComparison.OrdinalIgnoreCase)) continue;
                    if (!parts[1].EndsWith(":" + port)) continue;
                    // Socket que escuta tem endereço externo zerado (o nome do estado pode vir traduzido).
                    if (parts[2] != "0.0.0.0:0" && parts[2] != "[::]:0" && !parts[3].ToUpperInvariant().StartsWith("LISTEN")) continue;
                    int pid;
                    if (int.TryParse(parts[4], out pid) && pid > 0) pids.Add(pid);
                }
            }
        }
        catch { }
        var arr = new int[pids.Count];
        pids.CopyTo(arr);
        return arr;
    }

    // Encerra só o node.exe que escuta na 2785, com a árvore (o Chromium junto).
    public static string OpenWaStop()
    {
        return StopListener(OpenWaPort, "node", "o OpenWA");
    }

    // Encerra o processo `expected` (sem .exe) que escuta na porta, com a árvore.
    // Outro programa na porta é preservado.
    static string StopListener(int port, string expected, string what)
    {
        var pids = PidsListening(port);
        if (pids.Length == 0) return null;
        foreach (var pid in pids)
        {
            string name = "";
            try { using (var p = Process.GetProcessById(pid)) name = p.ProcessName; } catch { }
            if (!name.StartsWith(expected, StringComparison.OrdinalIgnoreCase))
                return "A porta " + port + " está com " + (name == "" ? "outro programa" : name + ".exe") + "; não mexi.";
            if (RunHidden("taskkill.exe", "/PID " + pid + " /T /F", Environment.SystemDirectory, 30000) != 0)
                return "O Windows não deixou encerrar " + what + " (PID " + pid + ").";
        }
        return null;
    }

    // ------------------------------------------------------- Caixa de ferramenta
    // Ferramentas locais em <raiz>\tools (ex.: carretel paramétrico), servidas por
    // "python -m http.server" só em 127.0.0.1. Roda como o usuário, sem UAC.
    // As páginas usam WebAssembly, que não carrega via file://, por isso o servidor.
    public const int ToolsPort = 8790;

    public static string ToolsDir(string root) { return Path.Combine(root, "tools"); }

    public static bool ToolsInstalled(string root)
    {
        return File.Exists(Path.Combine(ToolsDir(root), "index.html"));
    }

    public static bool ToolsHealthy()
    {
        return HttpOk("http://127.0.0.1:" + ToolsPort + "/");
    }

    public static string ToolsStart(string root)
    {
        if (!ToolsInstalled(root)) return "Não encontrei tools\\index.html.";
        if (ToolsHealthy()) return null;
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "logs"));
            var cmd = "/c \"\"" + Python(root) + "\" -m http.server " + ToolsPort +
                      " --bind 127.0.0.1 --directory tools > logs\\caixa-ferramenta.log 2>&1\"";
            var psi = new ProcessStartInfo("cmd.exe", cmd)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = root,
            };
            psi.EnvironmentVariables["PYTHONUTF8"] = "1";
            psi.EnvironmentVariables["PYTHONUNBUFFERED"] = "1";
            Process.Start(psi);
            return null;
        }
        catch (Exception ex) { return "Não consegui iniciar: " + ex.Message; }
    }

    public static string ToolsStop()
    {
        return StopListener(ToolsPort, "python", "a caixa de ferramenta");
    }
}

// ------------------------------------------------------------------ aplicações
// Cada aplicação que o painel controla. Para acrescentar outra no futuro,
// crie uma subclasse e inclua em PainelForm.
abstract class App
{
    public abstract string Name { get; }
    public virtual string Note { get { return null; } }
    public abstract string Url { get; }
    public abstract string LogHint { get; }
    public abstract string[] LogFiles { get; }
    public abstract Image Icon { get; }
    public virtual bool NeedsAdmin { get { return false; } }
    public virtual bool Installed() { return true; }
    public virtual string NotInstalledHint { get { return ""; } }
    public abstract bool Healthy();
    public abstract int StartSeconds { get; }
    // Devolvem null se deu certo, ou a mensagem de erro.
    public abstract string Start();
    public abstract string Stop();
    public virtual string Restart()
    {
        var err = Stop();
        if (err != null) return err;
        for (int i = 0; i < 30 && Healthy(); i++) Thread.Sleep(500);
        Thread.Sleep(1000);
        return Start();
    }
}

class ErpApp : App
{
    readonly string root;
    readonly int port;
    public ErpApp(string root) { this.root = root; port = Erp.ReadPort(root); }
    public override string Name { get { return "Servidor do ERP"; } }
    public override string Url { get { return "http://127.0.0.1:" + port; } }
    public override string LogHint { get { return "logs\\server.log"; } }
    // server.log (saída) e server.err.log (o uvicorn escreve o log no stderr);
    // painel-server.log é o modo sem tarefa agendada.
    public override string[] LogFiles
    {
        get
        {
            var d = Path.Combine(root, "logs");
            return new[] { Path.Combine(d, "server.log"), Path.Combine(d, "server.err.log"), Path.Combine(d, "painel-server.log") };
        }
    }
    public override Image Icon { get { return Icons.Pato(); } }
    public override bool NeedsAdmin { get { return true; } }
    public override bool Healthy() { return Erp.IsHealthy(port); }
    public override int StartSeconds { get { return 40; } }
    public int Port { get { return port; } }

    string Run(string action)
    {
        int code = Erp.RunAction(root, action);
        if (code == 0) return null;
        if (code == -1223) return "Cancelado: o Windows pediu permissão de administrador.";
        return "Não deu certo (código " + code + "). Veja logs\\server.err.log.";
    }
    public override string Start() { return Run("abrir"); }
    public override string Stop() { return Run("fechar"); }
    public override string Restart() { return Run("reiniciar"); }
}

class OpenWaApp : App
{
    readonly string root;
    public OpenWaApp(string root) { this.root = root; }
    public override string Name { get { return "WhatsApp (OpenWA)"; } }
    public override string Note { get { return "Canal não oficial: use só um número dedicado."; } }
    public override string Url { get { return "http://localhost:" + Erp.OpenWaPort; } }
    public override string LogHint { get { return "logs\\openwa.log"; } }
    public override string[] LogFiles { get { return new[] { Path.Combine(root, "logs", "openwa.log") }; } }
    public override Image Icon { get { return Icons.Chat(); } }
    public override bool Installed() { return Erp.OpenWaInstalled(root); }
    public override string NotInstalledHint { get { return "Rode scripts\\openwa\\instalar-openwa.ps1."; } }
    public override bool Healthy() { return Erp.OpenWaHealthy(); }
    public override int StartSeconds { get { return 60; } }
    public override string Start() { return Erp.OpenWaStart(root); }
    public override string Stop() { return Erp.OpenWaStop(); }
}

class ToolsApp : App
{
    readonly string root;
    public ToolsApp(string root) { this.root = root; }
    public override string Name { get { return "Caixa de ferramenta"; } }
    public override string Note { get { return "Ferramentas locais, como o gerador de carretel paramétrico."; } }
    public override string Url { get { return "http://127.0.0.1:" + Erp.ToolsPort + "/"; } }
    public override string LogHint { get { return "logs\\caixa-ferramenta.log"; } }
    public override string[] LogFiles { get { return new[] { Path.Combine(root, "logs", "caixa-ferramenta.log") }; } }
    public override Image Icon { get { return Icons.Caixa(); } }
    public override bool Installed() { return Erp.ToolsInstalled(root); }
    public override string NotInstalledHint { get { return "Falta a pasta tools com o index.html."; } }
    public override bool Healthy() { return Erp.ToolsHealthy(); }
    public override int StartSeconds { get { return 15; } }
    public override string Start() { return Erp.ToolsStart(root); }
    public override string Stop() { return Erp.ToolsStop(); }
}

// ------------------------------------------------------------------ ícones
static class Icons
{
    // Caixa de ferramentas desenhada (alça, corpo e fecho).
    public static Image Caixa()
    {
        var bmp = new Bitmap(64, 64);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using (var alca = new Pen(Color.FromArgb(250, 204, 21), 5))
                g.DrawArc(alca, 20, 8, 24, 20, 180, 180);
            using (var corpo = new SolidBrush(Color.FromArgb(249, 115, 22)))
                g.FillRectangle(corpo, 6, 18, 52, 38);
            using (var tampa = new SolidBrush(Color.FromArgb(234, 88, 12)))
                g.FillRectangle(tampa, 6, 18, 52, 12);
            using (var fecho = new SolidBrush(Color.FromArgb(250, 204, 21)))
                g.FillRectangle(fecho, 27, 26, 10, 9);
        }
        return bmp;
    }

    // Pato da PatoBoia, embutido na exe (recurso "pato.png").
    public static Image Pato()
    {
        try
        {
            var s = typeof(Icons).Assembly.GetManifestResourceStream("pato.png");
            if (s != null) return Image.FromStream(s);
        }
        catch { }
        return Chat();
    }

    // Balão de conversa genérico (não é o logotipo do WhatsApp).
    public static Image Chat()
    {
        var bmp = new Bitmap(64, 64);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using (var b = new SolidBrush(Color.FromArgb(34, 197, 94)))
            {
                g.FillEllipse(b, 6, 6, 52, 46);
                g.FillPolygon(b, new[] { new Point(14, 40), new Point(8, 58), new Point(28, 48) });
            }
            using (var w = new SolidBrush(Color.White))
            {
                g.FillEllipse(w, 18, 25, 7, 7);
                g.FillEllipse(w, 29, 25, 7, 7);
                g.FillEllipse(w, 40, 25, 7, 7);
            }
        }
        return bmp;
    }
}

// ------------------------------------------------------------------ logs
// Acompanha um arquivo de log como "tail -f": lê só o que foi acrescentado.
// Abre e fecha a cada leitura, com compartilhamento total, para não travar
// o rodízio de logs do serve.ps1 (server.log -> server.1.log).
class LogTail
{
    readonly string path;
    long pos = -1;
    bool missingShown;
    public LogTail(string path) { this.path = path; }

    public string Poll()
    {
        try
        {
            if (!File.Exists(path))
            {
                if (pos > 0) { pos = 0; return "--- " + Path.GetFileName(path) + " foi trocado ---\n"; }
                pos = 0;
                return null;
            }
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                long len = fs.Length;
                string prefix = "";
                if (pos < 0)
                {
                    // Primeira leitura: só o final do arquivo.
                    pos = Math.Max(0, len - 16 * 1024);
                    prefix = "--- " + Path.GetFileName(path) + " ---\n";
                }
                else if (len < pos)
                {
                    pos = 0;
                    prefix = "--- " + Path.GetFileName(path) + " recomeçou ---\n";
                }
                if (len == pos) return prefix.Length > 0 ? prefix : null;
                fs.Seek(pos, SeekOrigin.Begin);
                var buf = new byte[Math.Min(len - pos, 256 * 1024)];
                int n = fs.Read(buf, 0, buf.Length);
                // Consome só até a última quebra de linha (linha completa e UTF-8 inteiro).
                int last = Array.LastIndexOf(buf, (byte)'\n', n - 1);
                if (last < 0) return prefix.Length > 0 ? prefix : null;
                int start = 0;
                if (prefix.Length > 0 && pos > 0)
                {
                    // Pula a primeira linha, que pode estar cortada.
                    int first = Array.IndexOf(buf, (byte)'\n', 0, last + 1);
                    start = first + 1;
                }
                pos += last + 1;
                missingShown = false;
                return prefix + System.Text.Encoding.UTF8.GetString(buf, start, last + 1 - start);
            }
        }
        catch (UnauthorizedAccessException)
        {
            if (missingShown) return null;
            missingShown = true;
            return "--- sem permissão para ler " + Path.GetFileName(path) + " ---\n";
        }
        catch { return null; }
    }
}

// ------------------------------------------------------------------ tela
// Uma faixa por programa: ícone na barra lateral e, ao lado, o painel com
// status, botões e a janela de log em tempo real.
class AppPanel
{
    public readonly App App;
    public readonly Panel Side = new Panel();
    public readonly Panel Main = new Panel();
    readonly Label sideDot = new Label();
    readonly Label dot = new Label();
    readonly Label status = new Label();
    readonly Label detail = new Label();
    public readonly Button BtnStart = new Button();
    public readonly Button BtnRestart = new Button();
    public readonly Button BtnStop = new Button();
    readonly LinkLabel link = new LinkLabel();
    readonly TextBox log = new TextBox();
    readonly LogTail[] tails;
    public bool Busy, Checking, LastInstalled = true, LastHealthy;
    public string LastError;

    public static readonly Color Purple = Color.FromArgb(76, 29, 149);
    public static readonly Color Yellow = Color.FromArgb(250, 204, 21);

    public AppPanel(App app)
    {
        App = app;
        tails = Array.ConvertAll(app.LogFiles, f => new LogTail(f));

        // Barra lateral: ícone, nome curto e bolinha.
        Side.Dock = DockStyle.Fill;
        Side.BackColor = Purple;
        Side.Margin = new Padding(0);
        var pic = new PictureBox { Image = app.Icon, SizeMode = PictureBoxSizeMode.Zoom, Size = new Size(56, 56), BackColor = Color.Transparent };
        var name = new Label { Text = app.Name.Replace(" (", "\n("), ForeColor = Color.White, Font = new Font("Segoe UI", 8.5f), TextAlign = ContentAlignment.TopCenter, AutoSize = false, Size = new Size(104, 36) };
        sideDot.Text = "●";
        sideDot.Font = new Font("Segoe UI", 12f);
        sideDot.ForeColor = Color.Gray;
        sideDot.AutoSize = true;
        sideDot.BackColor = Color.Transparent;
        Side.Controls.AddRange(new Control[] { pic, name, sideDot });
        Side.Resize += (s, e) =>
        {
            int cy = Math.Max(8, Side.Height / 2 - 52);
            pic.Location = new Point((Side.Width - 56) / 2, cy);
            name.Location = new Point((Side.Width - 104) / 2, cy + 60);
            sideDot.Location = new Point((Side.Width - sideDot.Width) / 2, cy + 96);
        };

        // Painel principal: cabeçalho + log.
        Main.Dock = DockStyle.Fill;
        Main.Margin = new Padding(0);
        Main.Padding = new Padding(12, 10, 12, 10);
        Main.BackColor = Color.White;

        var head = new Panel { Dock = DockStyle.Top, Height = 78 };
        var title = new Label { Text = app.Name, Font = new Font("Segoe UI Semibold", 13f), AutoSize = true, Location = new Point(0, 0) };
        dot.Text = "●";
        dot.Font = new Font("Segoe UI", 11f);
        dot.AutoSize = true;
        dot.ForeColor = Color.Gray;
        status.Text = "Verificando…";
        status.Font = new Font("Segoe UI Semibold", 10f);
        status.AutoSize = true;
        int tw = TextRenderer.MeasureText(app.Name, title.Font).Width;
        dot.Location = new Point(tw + 10, 2);
        status.Location = new Point(tw + 30, 5);
        detail.ForeColor = Color.DimGray;
        detail.AutoSize = false;
        detail.Size = new Size(560, 20);
        detail.Location = new Point(0, 30);
        if (app.Note != null) detail.Text = app.Note;

        int x = 0;
        BtnStart.Text = "▶  Iniciar";
        BtnRestart.Text = "⟳  Reiniciar";
        BtnStop.Text = "■  Encerrar";
        foreach (var b in new[] { BtnStart, BtnRestart, BtnStop })
        {
            b.Size = new Size(118, 30);
            b.Location = new Point(x, 50);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderColor = Purple;
            b.BackColor = Color.White;
            b.ForeColor = Purple;
            x += 126;
        }
        BtnStart.BackColor = Purple;
        BtnStart.ForeColor = Color.White;
        // Botão desativado fica cinza, para não parecer clicável.
        foreach (var b in new[] { BtnStart, BtnRestart, BtnStop })
        {
            var btn = b;
            bool primary = btn == BtnStart;
            btn.EnabledChanged += (s, e) =>
            {
                btn.BackColor = btn.Enabled ? (primary ? Purple : Color.White) : Color.FromArgb(244, 244, 245);
                btn.FlatAppearance.BorderColor = btn.Enabled ? Purple : Color.FromArgb(212, 212, 216);
            };
        }

        link.Text = "Abrir no navegador";
        link.AutoSize = true;
        link.Location = new Point(x + 6, 56);
        link.LinkClicked += (s, e) => { try { Process.Start(app.Url); } catch { } };

        var clear = new LinkLabel { Text = "Limpar log", AutoSize = true, Location = new Point(x + 150, 56) };
        clear.LinkClicked += (s, e) => log.Clear();

        head.Controls.AddRange(new Control[] { title, dot, status, detail, BtnStart, BtnRestart, BtnStop, link, clear });

        log.Multiline = true;
        log.ReadOnly = true;
        log.WordWrap = false;
        log.ScrollBars = ScrollBars.Both;
        log.Dock = DockStyle.Fill;
        log.Font = new Font("Consolas", 9f);
        log.BackColor = Color.FromArgb(24, 24, 27);
        log.ForeColor = Color.FromArgb(228, 228, 231);
        log.BorderStyle = BorderStyle.None;
        var logBox = new Panel { Dock = DockStyle.Fill, Padding = new Padding(0, 6, 0, 0) };
        logBox.Controls.Add(log);

        Main.Controls.Add(logBox);
        Main.Controls.Add(head);
    }

    public void Set(Color color, string text, string info)
    {
        dot.ForeColor = color;
        sideDot.ForeColor = color;
        status.Text = text;
        detail.Text = info ?? "";
    }

    public void Append(string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        text = text.Replace("\r\n", "\n").Replace("\n", "\r\n");
        // Mantém a janela leve: guarda só os últimos ~200 mil caracteres.
        if (log.TextLength + text.Length > 200000)
        {
            var keep = log.Text;
            keep = keep.Substring(Math.Max(0, keep.Length - 100000));
            log.Text = keep;
        }
        log.SelectionStart = log.TextLength;
        log.SelectionLength = 0;
        log.AppendText(text);
        log.ScrollToCaret();
    }

    public void Note(string text)
    {
        Append("--- " + DateTime.Now.ToString("HH:mm:ss") + " " + text + " ---\n");
    }

    public void PollLogs()
    {
        foreach (var t in tails) Append(t.Poll());
    }
}

class PainelForm : Form
{
    static readonly Color Green = Color.FromArgb(22, 163, 74);
    static readonly Color Red = Color.FromArgb(220, 38, 38);
    static readonly Color Amber = Color.FromArgb(217, 119, 6);

    readonly System.Collections.Generic.List<AppPanel> panels = new System.Collections.Generic.List<AppPanel>();
    readonly System.Windows.Forms.Timer statusTimer = new System.Windows.Forms.Timer();
    readonly System.Windows.Forms.Timer logTimer = new System.Windows.Forms.Timer();

    public PainelForm(string root)
    {
        Text = "ERP PatoBoia - Serviços";
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        Font = new Font("Segoe UI", 10f);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(1000, 860);
        MinimumSize = new Size(820, 640);

        var apps = new App[] { new ErpApp(root), new OpenWaApp(root), new ToolsApp(root) };
        var grid = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            RowCount = apps.Length,
            Margin = new Padding(0),
            Padding = new Padding(0),
            CellBorderStyle = TableLayoutPanelCellBorderStyle.Single,
            BackColor = Color.FromArgb(228, 228, 231),
        };
        grid.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 120));
        grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (int i = 0; i < apps.Length; i++)
        {
            grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100f / apps.Length));
            var p = new AppPanel(apps[i]);
            var ap = p;
            p.BtnStart.Click += (s, e) => Run(ap, "start");
            p.BtnRestart.Click += (s, e) => Run(ap, "restart");
            p.BtnStop.Click += (s, e) => Run(ap, "stop");
            grid.Controls.Add(p.Side, 0, i);
            grid.Controls.Add(p.Main, 1, i);
            panels.Add(p);
        }
        Controls.Add(grid);

        statusTimer.Interval = 2000;
        statusTimer.Tick += (s, e) => CheckAll();
        logTimer.Interval = 1000;
        logTimer.Tick += (s, e) => { foreach (var p in panels) p.PollLogs(); };
        Shown += (s, e) =>
        {
            foreach (var p in panels) p.PollLogs();
            CheckAll();
            statusTimer.Start();
            logTimer.Start();
        };
    }

    void Ui(Action a)
    {
        try { BeginInvoke(a); } catch { }
    }

    void CheckAll()
    {
        foreach (var panel in panels)
        {
            if (panel.Checking) continue;
            panel.Checking = true;
            var p = panel;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                bool installed = p.App.Installed();
                bool ok = installed && p.App.Healthy();
                Ui(() => { p.Checking = false; Apply(p, installed, ok); });
            });
        }
    }

    void Apply(AppPanel p, bool installed, bool healthy)
    {
        if (!p.Busy && (healthy != p.LastHealthy || installed != p.LastInstalled)) p.LastError = null;
        p.LastInstalled = installed;
        p.LastHealthy = healthy;
        if (p.Busy) return;
        if (!installed) p.Set(Color.Gray, "Não instalado", p.App.NotInstalledHint);
        else if (healthy) p.Set(Green, "Rodando", p.App.Url + (p.App.Note != null ? "   ·   " + p.App.Note : ""));
        else p.Set(Red, "Parado", p.App.Note);
        p.BtnStart.Enabled = installed && !healthy;
        // Encerrar e Reiniciar ficam ativos mesmo parado: pode estar subindo ou travado.
        p.BtnRestart.Enabled = installed;
        p.BtnStop.Enabled = installed;
        if (p.LastError != null) p.Set(p.LastHealthy ? Green : Red, p.LastHealthy ? "Rodando" : "Parado", p.LastError);
    }

    static bool WaitFor(Func<bool> healthy, bool wanted, int seconds)
    {
        for (int i = 0; i < seconds * 2; i++)
        {
            if (healthy() == wanted) return true;
            Thread.Sleep(500);
        }
        return false;
    }

    void Run(AppPanel p, string action)
    {
        if (p.Busy) return;
        p.Busy = true;
        p.LastError = null;
        p.BtnStart.Enabled = p.BtnRestart.Enabled = p.BtnStop.Enabled = false;
        string verb = action == "start" ? "Iniciando…" : action == "stop" ? "Encerrando…" : "Reiniciando…";
        p.Set(Amber, verb, p.App.NeedsAdmin ? "Confirme a permissão do Windows, se pedir." : "");
        p.Note("painel: " + verb.TrimEnd('…').ToLowerInvariant());

        ThreadPool.QueueUserWorkItem(_ =>
        {
            string error = null;
            if (!(action == "start" && p.App.Healthy()))
            {
                error = action == "start" ? p.App.Start() : action == "stop" ? p.App.Stop() : p.App.Restart();
                bool wantUp = action != "stop";
                if (error == null && !WaitFor(p.App.Healthy, wantUp, wantUp ? p.App.StartSeconds : 15))
                    error = wantUp
                        ? "Não respondeu em " + p.App.StartSeconds + " s. Veja o log abaixo."
                        : "Ainda responde. Tente Encerrar de novo.";
            }
            bool installed = p.App.Installed();
            bool now = installed && p.App.Healthy();
            var err = error;
            Ui(() =>
            {
                p.Busy = false;
                p.LastInstalled = installed;
                p.LastHealthy = now;
                p.LastError = err;
                p.Note(err == null ? "painel: pronto" : "painel: " + err);
                Apply(p, installed, now);
            });
        });
    }
}
