using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

sealed class Workspace : Form
{
    const string Host = "workspace.invalid";
    const string Page = "https://" + Host + "/index.html";
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    readonly WebView2 view = new WebView2();
    readonly System.Windows.Forms.Timer previewTimer = new System.Windows.Forms.Timer { Interval = 200 };
    VoicePreview preview;
    readonly bool smoke;
    static bool paneTest;
    readonly System.Collections.Generic.Dictionary<string,string> samples = new System.Collections.Generic.Dictionary<string,string>();
    readonly System.Web.Script.Serialization.JavaScriptSerializer serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, int flags);
    string testProfile;
    Embedded embedded;
    Process bridge;
    StreamWriter input;
    bool stopping;
    string error = "";

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args)
    {
        paneTest = args.Length == 1 && args[0] == "--check-panes";
        bool smoke = paneTest || args.Length == 1 && args[0] == "--smoke";
        bool first;
        using (var gate = new Mutex(true, @"Local\Workspace.Codex." + (smoke ? "Smoke" : "Desktop"), out first))
        {
            if (!first)
            {
                if (!smoke) MessageBox.Show("Workspace 已在运行，请从任务栏切换。", "Workspace");
                return;
            }
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var window = new Workspace(smoke);
            Application.Run(window);
            // WebView2 releases its profile files shortly after closing the form.
            if (window.testProfile != null)
            {
                for (int i = 0; i < 20; i++)
                {
                    try { Directory.Delete(window.testProfile, true); break; }
                    catch (DirectoryNotFoundException) { break; }
                    catch (UnauthorizedAccessException) { break; }
                    catch (IOException) { Thread.Sleep(100); }
                }
            }
        }
    }

    Workspace(bool testing)
    {
        smoke = testing;
        Text = smoke ? "Workspace · 自检" : "Workspace";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(880, 560);
        Size = new Size(1420, 920);
        BackColor = Color.FromArgb(26, 27, 28);
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        view.Dock = DockStyle.Fill;
        view.DefaultBackgroundColor = BackColor;
        Controls.Add(view);
        previewTimer.Tick += (s, e) => {
            if (stopping) return;
            var message = preview.Poll();
            if (message != null) view.CoreWebView2.PostWebMessageAsJson(message);
        };
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            var profile = smoke ? Path.Combine(Path.GetTempPath(), "Workspace-test-" + Guid.NewGuid().ToString("N"))
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Workspace", "Profile");
            if (smoke) testProfile = profile;
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            if (stopping) return;
            await view.EnsureCoreWebView2Async(environment);
            if (stopping) return;
            var web = view.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping(Host, Path.Combine(Root, "app"), CoreWebView2HostResourceAccessKind.Deny);
            web.Settings.AreDevToolsEnabled = false;
            web.Settings.AreDefaultContextMenusEnabled = false;
            web.Settings.AreBrowserAcceleratorKeysEnabled = false;
            web.Settings.AreHostObjectsAllowed = false;
            web.Settings.IsGeneralAutofillEnabled = false;
            web.Settings.IsPasswordAutosaveEnabled = false;
            web.NavigationStarting += (s, a) => a.Cancel = a.Uri != Page;
            web.NewWindowRequested += (s, a) => a.Handled = true;
            web.DownloadStarting += (s, a) => a.Cancel = true;
            web.PermissionRequested += (s, a) => {
                bool paste = a.IsUserInitiated && a.PermissionKind == CoreWebView2PermissionKind.ClipboardRead
                    && web.Source == Page && (a.Uri == Page || a.Uri == "https://" + Host + "/");
                a.SavesInProfile = false;
                a.State = paste ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            };
            web.Settings.IsZoomControlEnabled = false;
            embedded = new Embedded(this, view, line => {
                if (!stopping) input.WriteLine(paneTest ? line.Replace("\"kind\":\"native\"", "\"kind\":\"local\"") : line);
            },
                line => { if (!stopping) web.PostWebMessageAsJson(line); });
            web.WebMessageReceived += (s, a) => {
                if (stopping || a.Source != Page) return;
                try {
                    var line = a.WebMessageAsJson;
                    if (!embedded.Handle(line)) input.WriteLine(line);
                }
                catch (IOException ex) { Fail("WSL 连接已断开。 " + ex.Message); }
            };
            web.NavigationCompleted += async (s, a) => {
                if (stopping) return;
                if (!a.IsSuccess) Fail("无法加载 app/index.html " + a.WebErrorStatus);
                else if (paneTest) await CheckPanes(web);
                else if (smoke) await Smoke(web);
            };
            StartBridge();
            web.Navigate(Page);
        }
        catch (Exception ex) { Fail(ex.ToString()); }
    }

    void StartBridge()
    {
        string script = Path.Combine(Root, "app", "bridge.py");
        if (!File.Exists(script) || script[1] != ':') throw new IOException("请从本机磁盘运行完整的 Workspace 目录。");
        string path = "/mnt/" + char.ToLowerInvariant(script[0]) + script.Substring(2).Replace('\\', '/');
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "wsl.exe"),
            "--exec python3 -u \"" + path + "\"" + (smoke ? " --no-voice" : "")) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        bridge = Process.Start(start);
        input = new StreamWriter(bridge.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
        bridge.ErrorDataReceived += (s, a) => {
            if (a.Data != null) error = a.Data.Replace("\0", "");
        };
        bridge.BeginErrorReadLine();
        Receive();
    }

    async void Receive()
    {
        try
        {
            while (!stopping)
            {
                string line = await bridge.StandardOutput.ReadLineAsync();
                if (stopping) return;
                if (line == null) { Fail("WSL 服务已退出，请检查默认发行版和 Python 3。\n" + error); return; }
                if (paneTest) {
                    var m=serializer.Deserialize<System.Collections.Generic.Dictionary<string,object>>(line);
                    if ((string)m["op"]=="output") {
                        var id=(string)m["id"];
                        if (!samples.ContainsKey(id)) samples[id]="";
                        samples[id]+=Encoding.UTF8.GetString(Convert.FromBase64String((string)m["data"]));
                    }
                }
                if (!embedded.Receive(line)) view.CoreWebView2.PostWebMessageAsJson(line);
                if (line.Contains("\"voiceInfo\"")) {
                    var m = serializer.Deserialize<System.Collections.Generic.Dictionary<string,object>>(line);
                    Guid thread;
                    object binding;
                    if ((string)m["op"] == "voiceInfo" && m.TryGetValue("thread", out binding) &&
                        Guid.TryParseExact(binding as string, "D", out thread)) {
                        preview = new VoicePreview(thread);
                        previewTimer.Start();
                    }
                }
            }
        }
        catch (Exception ex) { Fail(ex.Message); }
    }

    async Task CheckPanes(CoreWebView2 web)
    {
        try {
            await web.ExecuteScriptAsync(@"document.querySelector('[data-kind=native]').click();
                document.querySelector('#host').value='test.invalid';
                document.querySelector('#submit').click();
                document.querySelector('#new').click(); document.querySelector('#submit').click();
                document.querySelector('#layouts button:nth-child(2)').click()");
            await Task.Delay(1850);
            await web.ExecuteScriptAsync(@"sessions.forEach(s=>send(s,'nativeInput',{data:'echo WS_$((314+159)) && stty size\r'}))");
            await Task.Delay(800);
            await web.ExecuteScriptAsync("document.querySelector('#layouts button').click()");
            await Task.Delay(350);
            await web.ExecuteScriptAsync("document.querySelector('#settings').click()");
            await Task.Delay(300);
            foreach(Control child in Controls)
                if(child!=view && child.Visible)throw new Exception("Pane covers modal");
            await web.ExecuteScriptAsync("document.querySelector('#cancel').click();document.querySelector('#layouts button:nth-child(2)').click()");
            Width=Math.Max(960,Width-260);
            await Task.Delay(650);
            await web.ExecuteScriptAsync(@"sessions.forEach(s=>send(s,'nativeInput',{data:'echo WS_$((314+160)) && stty size\r'}))");
            await Task.Delay(900);
            using(var b=new Bitmap(Width,Height)) {
                using(var g=Graphics.FromImage(b)) {
                    var dc=g.GetHdc(); PrintWindow(Handle,dc,2);g.ReleaseHdc(dc);
                }
                b.Save(Path.Combine(Root,"panes.png"),System.Drawing.Imaging.ImageFormat.Png);
            }
            int visible=0;
            foreach(Control child in Controls)if(child!=view && child.Visible)visible++;
            var log=" Visible="+visible; bool pass=samples.Count==2 && visible==2;
            foreach(var output in samples.Values) {
                var sizes=System.Text.RegularExpressions.Regex.Matches(output,@"(?m)^\d+ \d+\r?$");
                bool ok=output.Contains("WS_473") && output.Contains("WS_474") && sizes.Count>=2 && sizes[0].Value!=sizes[1].Value;
                pass &= ok;
                log+=" pane="+ok;
                foreach(System.Text.RegularExpressions.Match size in sizes)log+=" ["+size.Value.Trim()+"]";
            }
            if(!pass){Fail("Pane input and resize "+log);return;}
            File.WriteAllText(Path.Combine(Root,"smoke.txt"),"PASS "+log);
            Close();
        } catch(Exception ex){Fail(ex.ToString());}
    }

    async Task Smoke(CoreWebView2 web)
    {
        try
        {
            await web.ExecuteScriptAsync(@"(()=>{
                document.querySelector('[data-kind=local]').click();
                document.querySelector('#submit').click();
                document.querySelector('#new').click();
                document.querySelector('#kind').value='local';
                document.querySelector('#kind').onchange();
                document.querySelector('#submit').click();
                document.querySelector('#layouts button:nth-child(2)').click();
                const t=views.get(sessions[0].id).term;
                setTimeout(()=>t.input('echo WS_$((314+159))\r',true),900);
                window.checkTerminal=()=>Array.from({length:t.buffer.active.length},(_,i)=>
                    t.buffer.active.getLine(i).translateToString()).join('').includes('WS_473');
            })()");
            string result = "";
            for (int i = 0; i < 50; i++)
            {
                await Task.Delay(300);
                if (stopping) return;
                result = await web.ExecuteScriptAsync(@"[typeof Terminal==='function',typeof FitAddon?.FitAddon==='function',window.checkTerminal(),document.querySelectorAll('article:not([hidden]) .xterm').length===2]");
                if (result == "[true,true,true,true]") break;
            }
            using (var file = File.Create(Path.Combine(Root, "smoke.png")))
                await web.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, file);
            if (result != "[true,true,true,true]") { Fail("Terminal, FitAddon, PTY, UI = " + result); return; }
            File.WriteAllText(Path.Combine(Root, "smoke.txt"), "PASS Terminal, FitAddon, WSL PTY, UI " + result);
            Close();
        }
        catch (Exception ex) { Fail(ex.ToString()); }
    }

    void Fail(string detail)
    {
        if (stopping) return;
        stopping = true;
        Environment.ExitCode = 1;
        if (smoke) File.WriteAllText(Path.Combine(Root, "smoke.txt"), "FAIL " + detail);
        else MessageBox.Show(this, detail, "Workspace", MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        stopping = true;
        previewTimer.Dispose();
        if (embedded != null) embedded.Dispose();
        if (input != null) try { input.Close(); } catch (IOException) { }
        if (bridge != null) bridge.Dispose();
        base.OnFormClosing(e);
    }
}
